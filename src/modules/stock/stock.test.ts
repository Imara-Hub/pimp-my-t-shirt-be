import { getNamedType, isObjectType, type GraphQLNamedType } from 'graphql';
import { Types, type ClientSession } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildSchema } from '../../graphql/schema.js';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import { ProductModel, VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as catalogue from '../catalogue/service.js';
import { updateSettings } from '../settings/service.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { ReservationModel, StockMovementImmutableError, StockMovementModel } from './model.js';
import * as stock from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { buildProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
let storage: LocalStorage;
let manager: StaffRecord;
let actor: ReturnType<typeof actorOf>;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  await removeTempStorage(storage);
  await disconnectTestDb();
});
beforeEach(async () => {
  for (const name of [
    'categories',
    'products',
    'product_slugs',
    'variants',
    'uploads',
    'stock_reservations',
    'settings',
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  // Insert-only collections are cleared through the driver, as in the audit tests.
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  manager = await insertStaff('MANAGER');
  actor = actorOf(manager);
});

// --- helpers ----------------------------------------------------------------------------------

/** A published product with one variant per size, each with `onHand` on the shelf. */
async function stocked(onHand: number, sizes: ('M' | 'L')[] = ['M']): Promise<VariantRecord[]> {
  const { product } = await buildProduct(actor, { sizes });
  const variants = await VariantModel.find({ productId: product._id }).sort({ _id: 1 }).lean();
  if (onHand > 0) {
    for (const v of variants) {
      await stock.receiveStock(actor, {
        variantId: v._id.toHexString(),
        quantity: onHand,
        reason: 'NEW_STOCK',
      });
    }
  }
  return VariantModel.find({ productId: product._id }).sort({ _id: 1 }).lean();
}

const levels = async (id: Types.ObjectId) => {
  const v = (await VariantModel.findById(id).lean())!;
  return { onHand: v.onHand, reserved: v.reserved };
};

const reserve = (lines: { variantId: Types.ObjectId | string; quantity: number }[], extra = {}) =>
  withTransaction((session) => stock.reserveStock({ lines, ...extra }, session));

const id = (v: VariantRecord) => v._id.toHexString();

// --- done when --------------------------------------------------------------------------------

describe('done when: 50 parallel attempts to buy the last shirt produce exactly one reservation', () => {
  it('one succeeds, 49 get OUT_OF_STOCK, and the numbers add up', async () => {
    const [last] = await stocked(1);
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => reserve([{ variantId: last!._id, quantity: 1 }])),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(49);
    for (const r of lost) expect(r.reason).toMatchObject({ code: 'OUT_OF_STOCK' });

    expect(await levels(last!._id)).toEqual({ onHand: 1, reserved: 1 });
    expect(await ReservationModel.countDocuments()).toBe(1);
    expect(await StockMovementModel.countDocuments({ type: 'RESERVE' })).toBe(1);
  });
});

// --- reserving --------------------------------------------------------------------------------

describe('reserveStock', () => {
  it('holds stock for the shop hold time and records a movement per line', async () => {
    const [m, l] = await stocked(5, ['M', 'L']);
    const before = Date.now();
    const r = await reserve(
      [
        { variantId: id(m!), quantity: 2 },
        { variantId: l!._id, quantity: 1 },
      ],
      { reference: 'order-1' },
    );
    expect(r.status).toBe('HELD');
    expect(r.reference).toBe('order-1');
    const holdMs = r.expiresAt!.getTime() - before;
    expect(holdMs).toBeGreaterThan(9.9 * 60_000);
    expect(holdMs).toBeLessThan(10.1 * 60_000);
    expect(await levels(m!._id)).toEqual({ onHand: 5, reserved: 2 });
    expect(await levels(l!._id)).toEqual({ onHand: 5, reserved: 1 });

    const moves = await StockMovementModel.find({ reservationId: r._id }).lean();
    expect(
      moves.map((mv) => [mv.type, mv.reservedChange, mv.reference, mv.actorType]).sort(),
    ).toEqual([
      ['RESERVE', 1, 'order-1', 'SYSTEM'],
      ['RESERVE', 2, 'order-1', 'SYSTEM'],
    ]);
  });

  it('is all or nothing: one short line leaves nothing reserved', async () => {
    const [m, l] = await stocked(2, ['M', 'L']);
    await expect(
      reserve([
        { variantId: m!._id, quantity: 1 },
        { variantId: l!._id, quantity: 3 },
      ]),
    ).rejects.toMatchObject({
      code: 'OUT_OF_STOCK',
      extensions: { details: { variantId: id(l!) } },
    });
    expect(await levels(m!._id)).toEqual({ onHand: 2, reserved: 0 });
    expect(await ReservationModel.countDocuments()).toBe(0);
    expect(await StockMovementModel.countDocuments({ type: 'RESERVE' })).toBe(0);
  });

  it('adds up lines for the same variant', async () => {
    const [m] = await stocked(3);
    await expect(
      reserve([
        { variantId: m!._id, quantity: 2 },
        { variantId: m!._id, quantity: 2 },
      ]),
    ).rejects.toMatchObject({ code: 'OUT_OF_STOCK' });
    const r = await reserve([
      { variantId: m!._id, quantity: 1 },
      { variantId: id(m!), quantity: 2 },
    ]);
    expect(r.lines).toEqual([expect.objectContaining({ quantity: 3, sku: m!.sku })]);
    expect(await levels(m!._id)).toEqual({ onHand: 3, reserved: 3 });
  });

  it('refuses inactive and unknown variants, and bad quantities', async () => {
    const [m, l] = await stocked(5, ['M', 'L']);
    await catalogue.setVariantActive(actor, m!._id, false);
    await expect(reserve([{ variantId: m!._id, quantity: 1 }])).rejects.toMatchObject({
      code: 'OUT_OF_STOCK',
    });
    await expect(reserve([{ variantId: new Types.ObjectId(), quantity: 1 }])).rejects.toMatchObject(
      {
        code: 'NOT_FOUND',
      },
    );
    for (const quantity of [0, -1, 1.5]) {
      await expect(reserve([{ variantId: l!._id, quantity }])).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
      });
    }
    await expect(reserve([])).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(await levels(l!._id)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('uses the hold time given, or the one in settings', async () => {
    const [m] = await stocked(5);
    const a = await reserve([{ variantId: m!._id, quantity: 1 }], { holdMinutes: 30 });
    expect(a.expiresAt!.getTime() - a.createdAt.getTime()).toBeGreaterThan(29.9 * 60_000);
    await updateSettings(actorOf(await insertStaff('OWNER')), { holdMinutes: 15 });
    const b = await reserve([{ variantId: m!._id, quantity: 1 }]);
    expect(b.expiresAt!.getTime() - b.createdAt.getTime()).toBeGreaterThan(14.9 * 60_000);
    expect(b.expiresAt!.getTime() - b.createdAt.getTime()).toBeLessThan(15.1 * 60_000);
  });
});

// --- reservation states -----------------------------------------------------------------------

describe('reservation states (rule 6 and 9)', () => {
  it('HELD -> CONFIRMED -> COMMITTED: the stock leaves the shelf', async () => {
    const [m] = await stocked(4);
    const r = await reserve([{ variantId: m!._id, quantity: 3 }]);
    const confirmed = await withTransaction((s) => stock.confirmReservation(r._id, s));
    expect(confirmed).toMatchObject({ status: 'CONFIRMED', expiresAt: null });
    expect(confirmed.confirmedAt).toBeInstanceOf(Date);
    expect(await levels(m!._id)).toEqual({ onHand: 4, reserved: 3 });

    const committed = await withTransaction((s) => stock.commitReservation(r._id.toHexString(), s));
    expect(committed.status).toBe('COMMITTED');
    expect(await levels(m!._id)).toEqual({ onHand: 1, reserved: 0 });
    const commit = await StockMovementModel.findOne({ type: 'COMMIT' }).lean();
    expect(commit).toMatchObject({
      onHandChange: -3,
      reservedChange: -3,
      onHandAfter: 1,
      reservedAfter: 0,
    });
  });

  it('a HELD or CONFIRMED reservation can be released: the stock is available again', async () => {
    const [m] = await stocked(4);
    const held = await reserve([{ variantId: m!._id, quantity: 1 }]);
    const confirmed = await reserve([{ variantId: m!._id, quantity: 2 }]);
    await withTransaction((s) => stock.confirmReservation(confirmed._id, s));
    expect(await levels(m!._id)).toEqual({ onHand: 4, reserved: 3 });

    const a = await withTransaction((s) => stock.releaseReservation(held._id, 'CANCELLED', s));
    const b = await withTransaction((s) => stock.releaseReservation(confirmed._id, 'CANCELLED', s));
    expect([a.status, b.status, a.releaseReason]).toEqual(['RELEASED', 'RELEASED', 'CANCELLED']);
    expect(await levels(m!._id)).toEqual({ onHand: 4, reserved: 0 });
    expect(await StockMovementModel.countDocuments({ type: 'RELEASE', reason: 'CANCELLED' })).toBe(
      2,
    );
  });

  it('every change not listed is refused and changes no stock', async () => {
    const [m] = await stocked(5);
    const held = await reserve([{ variantId: m!._id, quantity: 1 }]);
    const committed = await reserve([{ variantId: m!._id, quantity: 1 }]);
    await withTransaction(async (s) => {
      await stock.confirmReservation(committed._id, s);
      await stock.commitReservation(committed._id, s);
    });
    const released = await reserve([{ variantId: m!._id, quantity: 1 }]);
    await withTransaction((s) => stock.releaseReservation(released._id, 'CANCELLED', s));
    const before = await levels(m!._id);
    const movements = await StockMovementModel.countDocuments();

    const refused: [string, (s: ClientSession) => Promise<unknown>][] = [
      ['HELD -> COMMITTED', (s) => stock.commitReservation(held._id, s)],
      ['COMMITTED -> CONFIRMED', (s) => stock.confirmReservation(committed._id, s)],
      ['COMMITTED -> RELEASED', (s) => stock.releaseReservation(committed._id, 'CANCELLED', s)],
      ['RELEASED -> CONFIRMED', (s) => stock.confirmReservation(released._id, s)],
      ['RELEASED -> COMMITTED', (s) => stock.commitReservation(released._id, s)],
      ['RELEASED -> RELEASED', (s) => stock.releaseReservation(released._id, 'CANCELLED', s)],
    ];
    for (const [name, change] of refused) {
      await expect(withTransaction(change), name).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    }
    await expect(
      withTransaction((s) => stock.confirmReservation(new Types.ObjectId(), s)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await levels(m!._id)).toEqual(before);
    expect(await StockMovementModel.countDocuments()).toBe(movements);
  });

  it('a reservation and its stock roll back together when the caller fails', async () => {
    const [m] = await stocked(2);
    await expect(
      withTransaction(async (s) => {
        await stock.reserveStock({ lines: [{ variantId: m!._id, quantity: 2 }] }, s);
        throw new Error('the order could not be saved');
      }),
    ).rejects.toThrow('the order could not be saved');
    expect(await levels(m!._id)).toEqual({ onHand: 2, reserved: 0 });
    expect(await ReservationModel.countDocuments()).toBe(0);
    expect(await StockMovementModel.countDocuments({ type: 'RESERVE' })).toBe(0);
  });
});

// --- expiry job -------------------------------------------------------------------------------

describe('releaseExpiredHolds', () => {
  it('releases only HELD reservations past their expiry', async () => {
    const [m] = await stocked(10);
    const expired = await reserve([{ variantId: m!._id, quantity: 2 }], { holdMinutes: 1 });
    const fresh = await reserve([{ variantId: m!._id, quantity: 1 }], { holdMinutes: 30 });
    const confirmed = await reserve([{ variantId: m!._id, quantity: 3 }], { holdMinutes: 1 });
    await withTransaction((s) => stock.confirmReservation(confirmed._id, s));

    const inFiveMinutes = new Date(Date.now() + 5 * 60_000);
    expect(await stock.releaseExpiredHolds(inFiveMinutes)).toEqual({ released: 1, failed: 0 });
    const statuses = await Promise.all(
      [expired, fresh, confirmed].map(async (r) => (await stock.getReservation(r._id))!.status),
    );
    expect(statuses).toEqual(['RELEASED', 'HELD', 'CONFIRMED']);
    expect((await stock.getReservation(expired._id))!.releaseReason).toBe('EXPIRED');
    expect(await levels(m!._id)).toEqual({ onHand: 10, reserved: 4 });
    expect(await StockMovementModel.countDocuments({ type: 'RELEASE', reason: 'EXPIRED' })).toBe(1);
  });

  it('is safe when several servers run it at once: each hold is released exactly once', async () => {
    const [m] = await stocked(20);
    for (let i = 0; i < 10; i++)
      await reserve([{ variantId: m!._id, quantity: 2 }], { holdMinutes: 1 });
    const later = new Date(Date.now() + 5 * 60_000);
    const runs = await Promise.all([1, 2, 3, 4].map(() => stock.releaseExpiredHolds(later)));
    expect(runs.reduce((n, r) => n + r.released, 0)).toBe(10);
    expect(runs.every((r) => r.failed === 0)).toBe(true);
    expect(await levels(m!._id)).toEqual({ onHand: 20, reserved: 0 });
    expect(await StockMovementModel.countDocuments({ type: 'RELEASE' })).toBe(10);
  });

  it('a hold confirmed before the job runs stays confirmed', async () => {
    const [m] = await stocked(5);
    const r = await reserve([{ variantId: m!._id, quantity: 1 }], { holdMinutes: 1 });
    const later = new Date(Date.now() + 5 * 60_000);
    // Payment confirmed after the expiry time but before the job ran: the stock was still held.
    await withTransaction((s) => stock.confirmReservation(r._id, s));
    expect(await stock.releaseExpiredHolds(later)).toEqual({ released: 0, failed: 0 });
    expect(await levels(m!._id)).toEqual({ onHand: 5, reserved: 1 });
  });
});

// --- staff changes ----------------------------------------------------------------------------

describe('receive, adjust and write off', () => {
  it('receive adds stock, with a movement and an audit entry', async () => {
    const [m] = await stocked(0);
    const view = await stock.receiveStock(actor, {
      variantId: id(m!),
      quantity: 12,
      reason: 'NEW_STOCK',
      note: 'Delivery from supplier',
    });
    expect(view.variant).toMatchObject({ onHand: 12, reserved: 0 });
    expect(view.product._id.equals(m!.productId)).toBe(true);
    const move = await StockMovementModel.findOne({ variantId: m!._id }).lean();
    expect(move).toMatchObject({
      type: 'RECEIVE',
      onHandChange: 12,
      onHandAfter: 12,
      reason: 'NEW_STOCK',
      note: 'Delivery from supplier',
      actorType: 'STAFF',
      actorRole: 'MANAGER',
      sku: m!.sku,
    });
    expect(move!.actorId!.equals(manager._id)).toBe(true);
    const audit = await AuditEntryModel.findOne({ action: 'stock.receive' }).lean();
    expect(audit).toMatchObject({
      entityType: 'Variant',
      entityId: id(m!),
      before: { onHand: 0 },
      after: { onHand: 12, reason: 'NEW_STOCK', note: 'Delivery from supplier' },
    });
  });

  it('adjust sets the counted number and records the difference', async () => {
    const [m] = await stocked(10);
    await reserve([{ variantId: m!._id, quantity: 3 }]);
    const view = await stock.adjustStock(actor, {
      variantId: id(m!),
      countedOnHand: 7,
      reason: 'STOCK_COUNT',
    });
    expect(view.variant).toMatchObject({ onHand: 7, reserved: 3 });
    expect(await StockMovementModel.findOne({ type: 'ADJUST' }).lean()).toMatchObject({
      onHandChange: -3,
      onHandAfter: 7,
      reservedAfter: 3,
    });
    expect(await AuditEntryModel.findOne({ action: 'stock.adjust' }).lean()).toMatchObject({
      before: { onHand: 10 },
      after: { onHand: 7, reason: 'STOCK_COUNT' },
    });
  });

  it('adjust cannot go below what is reserved', async () => {
    const [m] = await stocked(10);
    await reserve([{ variantId: m!._id, quantity: 3 }]);
    await expect(
      stock.adjustStock(actor, { variantId: id(m!), countedOnHand: 2, reason: 'STOCK_COUNT' }),
    ).rejects.toMatchObject({
      code: 'STOCK_BELOW_RESERVED',
      extensions: { details: { reserved: 3 } },
    });
    expect(await levels(m!._id)).toEqual({ onHand: 10, reserved: 3 });
  });

  it('a count equal to the stored number records nothing', async () => {
    const [m] = await stocked(4);
    const movements = await StockMovementModel.countDocuments();
    await stock.adjustStock(actor, { variantId: id(m!), countedOnHand: 4, reason: 'STOCK_COUNT' });
    expect(await StockMovementModel.countDocuments()).toBe(movements);
    expect(await AuditEntryModel.countDocuments({ action: 'stock.adjust' })).toBe(0);
  });

  it('write off removes only available stock, never reserved stock', async () => {
    const [m] = await stocked(5);
    await reserve([{ variantId: m!._id, quantity: 4 }]);
    await expect(
      stock.writeOffStock(actor, { variantId: id(m!), quantity: 2, reason: 'DAMAGED' }),
    ).rejects.toMatchObject({
      code: 'STOCK_BELOW_RESERVED',
      extensions: { details: { available: 1, reserved: 4 } },
    });
    const view = await stock.writeOffStock(actor, {
      variantId: id(m!),
      quantity: 1,
      reason: 'DAMAGED',
    });
    expect(view.variant).toMatchObject({ onHand: 4, reserved: 4 });
    expect(await StockMovementModel.findOne({ type: 'WRITE_OFF' }).lean()).toMatchObject({
      onHandChange: -1,
      reason: 'DAMAGED',
    });
    expect(await AuditEntryModel.countDocuments({ action: 'stock.write_off' })).toBe(1);
  });

  it('parallel write-offs never take stock below zero', async () => {
    const [m] = await stocked(5);
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        stock.writeOffStock(actor, { variantId: id(m!), quantity: 1, reason: 'LOST' }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(await levels(m!._id)).toEqual({ onHand: 0, reserved: 0 });
    expect(await StockMovementModel.countDocuments({ type: 'WRITE_OFF' })).toBe(5);
  });

  it('needs a valid reason, a note for OTHER, and a whole positive quantity', async () => {
    const [m] = await stocked(5);
    const bad: [unknown, string][] = [
      [{ variantId: id(m!), quantity: 1, reason: 'OTHER' }, 'note'],
      [{ variantId: id(m!), quantity: 1, reason: 'OTHER', note: '   ' }, 'note'],
      [{ variantId: id(m!), quantity: 1, reason: 'DAMAGED' }, 'reason'],
      [{ variantId: id(m!), quantity: 0, reason: 'NEW_STOCK' }, 'quantity'],
      [{ variantId: id(m!), quantity: 2.5, reason: 'NEW_STOCK' }, 'quantity'],
      [{ variantId: id(m!), quantity: 10_001, reason: 'NEW_STOCK' }, 'quantity'],
      [{ variantId: 'nope', quantity: 1, reason: 'NEW_STOCK' }, 'variantId'],
    ];
    for (const [input, field] of bad) {
      await expect(stock.receiveStock(actor, input), field).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
        extensions: { details: { fields: { [field]: expect.any(String) as unknown } } },
      });
    }
    await expect(
      stock.adjustStock(actor, { variantId: id(m!), countedOnHand: -1, reason: 'STOCK_COUNT' }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(
      stock.receiveStock(actor, {
        variantId: new Types.ObjectId().toHexString(),
        quantity: 1,
        reason: 'NEW_STOCK',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const ok = await stock.receiveStock(actor, {
      variantId: id(m!),
      quantity: 1,
      reason: 'OTHER',
      note: 'Gift',
    });
    expect(ok.variant.onHand).toBe(6);
  });

  it('catalogue edits never change stock', async () => {
    const [m] = await stocked(5, ['M', 'L']);
    await reserve([{ variantId: m!._id, quantity: 2 }]);
    await catalogue.updateVariant(actor, m!._id, { price: 30_000, lowStockThreshold: 1 });
    await catalogue.setVariantActive(actor, m!._id, false);
    expect(await levels(m!._id)).toEqual({ onHand: 5, reserved: 2 });
    expect((await VariantModel.findById(m!._id).lean())!.lowStockThreshold).toBe(1);
  });

  it('movements cannot be edited or deleted', async () => {
    const [m] = await stocked(1);
    await expect(
      StockMovementModel.updateOne({ variantId: m!._id }, { $set: { onHandChange: 99 } }),
    ).rejects.toThrow(StockMovementImmutableError);
    await expect(StockMovementModel.deleteMany({})).rejects.toThrow(StockMovementImmutableError);
    expect(await StockMovementModel.countDocuments()).toBe(1);
  });
});

// --- reads ------------------------------------------------------------------------------------

describe('low stock and movement history', () => {
  it('lists active variants at or below their threshold, least available first', async () => {
    // Shop default 3; one variant has its own threshold of 10.
    const [m, l] = await stocked(5, ['M', 'L']); // 5 and 5: not low by default
    const [zero] = await stocked(0); // 0: low
    const [two] = await stocked(2); // 2: low
    await catalogue.updateVariant(actor, l!._id, { lowStockThreshold: 10 }); // 5 <= 10: low
    const [inactive, inL] = await stocked(1, ['M', 'L']); // 1 each: low, but M is off sale
    await catalogue.setVariantActive(actor, inactive!._id, false);
    const archived = await stocked(1);
    const product = await ProductModel.findById(archived[0]!.productId).lean();
    await catalogue.setProductStatus(actor, product!._id, 'ARCHIVED');

    const all = await stock.listLowStock({ first: 100 });
    const skus = all.edges.map((e) => e.node.variant.sku);
    expect(skus).toEqual([zero!.sku, inL!.sku, two!.sku, l!.sku]);
    expect(skus).not.toContain(m!.sku);
    expect(skus).not.toContain(inactive!.sku);

    // A reservation lowers what is available.
    await reserve([{ variantId: m!._id, quantity: 3 }]);
    expect(
      (await stock.listLowStock({ first: 100 })).edges.map((e) => e.node.variant.sku),
    ).toContain(m!.sku);

    // The shop setting moves the default threshold.
    await updateSettings(actorOf(await insertStaff('OWNER')), { lowStockThreshold: 0 });
    expect((await stock.listLowStock({ first: 100 })).edges.map((e) => e.node.variant.sku)).toEqual(
      [zero!.sku, l!.sku],
    );
  });

  it('pages through the low-stock list with a cursor', async () => {
    for (const n of [0, 1, 2]) await stocked(n);
    const first = await stock.listLowStock({ first: 2 });
    expect(first.pageInfo.hasNextPage).toBe(true);
    const second = await stock.listLowStock({ first: 2, after: first.pageInfo.endCursor });
    expect(second.edges.map((e) => e.node.variant.onHand)).toEqual([2]);
    expect(second.pageInfo.hasNextPage).toBe(false);
    await expect(stock.listLowStock({ first: 2, after: 'bad' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('the low-stock list over GraphQL names each variant’s product', async () => {
    const [zero] = await stocked(0);
    const token = (await loginAs(app, manager.email)).accessToken;
    const res = await gql<{
      lowStock: {
        edges: { node: { sku: string; product: { id: string; name: { en: string } } } }[];
      };
    }>(app, `{ lowStock { edges { node { sku product { id name { en } } } } } }`, {}, { token });
    expect(res.body.errors).toBeUndefined();
    const [row] = res.body.data!.lowStock.edges.map((e) => e.node);
    const product = await ProductModel.findById(zero!.productId).lean();
    expect(row).toEqual({
      sku: zero!.sku,
      product: { id: zero!.productId.toHexString(), name: { en: product!.name.en } },
    });
  });

  it('staff read the history over GraphQL, newest first, with who made each change', async () => {
    const [m] = await stocked(3);
    await stock.writeOffStock(actor, { variantId: id(m!), quantity: 1, reason: 'DAMAGED' });
    await reserve([{ variantId: m!._id, quantity: 1 }]);
    const token = (await loginAs(app, manager.email)).accessToken;
    const res = await gql<{
      stockMovements: { edges: { node: Record<string, unknown> }[] };
    }>(
      app,
      `query H($v: ID) { stockMovements(variantId: $v) { edges { node {
        type onHandChange reservedChange onHandAfter reservedAfter reason actorType actor { email } sku } } } }`,
      { v: id(m!) },
      { token },
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data!.stockMovements.edges.map((e) => e.node)).toEqual([
      expect.objectContaining({
        type: 'RESERVE',
        reservedChange: 1,
        actorType: 'SYSTEM',
        actor: null,
      }),
      expect.objectContaining({
        type: 'WRITE_OFF',
        onHandChange: -1,
        onHandAfter: 2,
        reason: 'DAMAGED',
      }),
      expect.objectContaining({
        type: 'RECEIVE',
        onHandChange: 3,
        actor: { email: manager.email },
        sku: m!.sku,
      }),
    ]);
  });
});

// --- GraphQL: staff and storefront views ------------------------------------------------------

describe('stock over GraphQL', () => {
  const PUBLIC = `query P($slug: String!) { product(slug: $slug) { inStock variants { size inStock fewLeft } } }`;

  it('the storefront sees in stock and few left, never the numbers', async () => {
    const [m, l] = await stocked(0, ['M', 'L']);
    const product = (await ProductModel.findById(m!.productId).lean())!;
    const read = async () =>
      (
        await gql<{ product: { inStock: boolean; variants: unknown[] } }>(app, PUBLIC, {
          slug: product.slug,
        })
      ).body.data!.product;

    expect(await read()).toEqual({
      inStock: false,
      variants: [
        { size: 'M', inStock: false, fewLeft: false },
        { size: 'L', inStock: false, fewLeft: false },
      ],
    });
    await stock.receiveStock(actor, { variantId: id(m!), quantity: 2, reason: 'NEW_STOCK' });
    await stock.receiveStock(actor, { variantId: id(l!), quantity: 20, reason: 'NEW_STOCK' });
    expect(await read()).toEqual({
      inStock: true,
      variants: [
        { size: 'M', inStock: true, fewLeft: true },
        { size: 'L', inStock: true, fewLeft: false },
      ],
    });
    // Held stock is not available to other buyers.
    await reserve([{ variantId: m!._id, quantity: 2 }]);
    expect((await read()).variants[0]).toEqual({ size: 'M', inStock: false, fewLeft: false });
  });

  it('no storefront type has a stock number field', () => {
    const schema = buildSchema();
    const seen = new Set<string>();
    const walk = (type: GraphQLNamedType) => {
      if (!isObjectType(type) || seen.has(type.name)) return;
      seen.add(type.name);
      for (const field of Object.values(type.getFields())) {
        if (field.astNode?.directives?.some((d) => d.name.value === 'staff')) continue;
        expect(
          ['onHand', 'reserved', 'available', 'lowStock'],
          `${type.name}.${field.name}`,
        ).not.toContain(field.name);
        walk(getNamedType(field.type));
      }
    };
    for (const field of Object.values(schema.getQueryType()!.getFields())) {
      if (field.astNode?.directives?.some((d) => d.name.value === 'public'))
        walk(getNamedType(field.type));
    }
    expect(seen).toContain('ProductVariant');
  });

  it('the in-stock filter shows only products with a size in stock', async () => {
    const [empty] = await stocked(0);
    const [full] = await stocked(3);
    const [held] = await stocked(1);
    await reserve([{ variantId: held!._id, quantity: 1 }]);
    const ids = async (filter: Record<string, unknown>) =>
      (await catalogue.listPublicProducts({ first: 100, filter })).edges.map((e) =>
        e.node._id.toHexString(),
      );
    expect(await ids({ inStock: true })).toEqual([full!.productId.toHexString()]);
    expect((await ids({})).sort()).toEqual(
      [empty, full, held].map((v) => v!.productId.toHexString()).sort(),
    );
  });

  it('staff see on hand, reserved, available and low stock; receiving needs MANAGER', async () => {
    const [m] = await stocked(4);
    await reserve([{ variantId: m!._id, quantity: 2 }]);
    const orders = await insertStaff('ORDER_STAFF');
    const query = `query C($id: ID!) { catalogueProduct(id: $id) { variants {
      onHand reserved available lowStock lowStockThresholdOverride } } }`;
    const token = (await loginAs(app, orders.email)).accessToken;
    const res = await gql<{ catalogueProduct: { variants: unknown[] } }>(
      app,
      query,
      { id: m!.productId.toHexString() },
      { token },
    );
    expect(res.body.data!.catalogueProduct.variants).toEqual([
      { onHand: 4, reserved: 2, available: 2, lowStock: true, lowStockThresholdOverride: null },
    ]);

    const receive = `mutation R($input: ReceiveStockInput!) { receiveStock(input: $input) { onHand available } }`;
    const input = { variantId: id(m!), quantity: 6, reason: 'NEW_STOCK' };
    expect(errorCode(await gql(app, receive, { input }, { token }))).toBe('FORBIDDEN');
    const managerToken = (await loginAs(app, manager.email)).accessToken;
    const ok = await gql<{ receiveStock: unknown }>(
      app,
      receive,
      { input },
      { token: managerToken },
    );
    expect(ok.body.data!.receiveStock).toEqual({ onHand: 10, available: 8 });
  });
});
