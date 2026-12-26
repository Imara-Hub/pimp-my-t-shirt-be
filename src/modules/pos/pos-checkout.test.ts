import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withTransaction } from '../../lib/transactions.js';
import { ReleaseReason } from '../../shared/stock.js';
import { setPayments } from '../../providers/payment/index.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import {
  CategoryModel,
  ProductModel,
  VariantModel,
  type CategoryRecord,
  type ProductRecord,
  type VariantRecord,
} from '../catalogue/model.js';
import { createPrintedProduct } from '../catalogue/pos-products.js';
import * as catalogue from '../catalogue/service.js';
import * as delivery from '../delivery/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import * as orders from '../orders/service.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { ReservationModel, StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { sendPosCalls } from './call-runner.js';
import { PosCallModel } from './model.js';
import { queuePosCall } from './calls.js';
import { posSyncStatus, syncFromPos } from './service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { readyPhoto } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { connectPos, FakePos } from '../../../test/helpers/fake-pos.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const pos = new FakePos();
const meta = { ip: '203.0.113.77' };
const PHONE = '0712 345 678';
let storage: LocalStorage;
let sms: ConsoleSms;
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
  await pos.start();
});
afterAll(async () => {
  connectPos(null);
  setSms(undefined);
  setPayments(undefined);
  await pos.stop();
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
    'carts',
    'delivery_zones',
    'orders',
    'counters',
    'customers',
    'phone_confirmations',
    'payments',
    'payment_webhook_events',
    'mock_payment_transactions',
    'pos_sync_state',
    'pos_calls',
    'notification_outbox',
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  pos.reset();
  connectPos(pos.url);
  sms = new ConsoleSms(false);
  setSms(sms);
  gateway = new MockPaymentProvider('test-only-mock-payment-secret-0123456789');
  setPayments(gateway);
  manager = actorOf(await insertStaff('MANAGER'));
});

// --- helpers ----------------------------------------------------------------------------------

const SKU = 'RN1-BLACK-M';

/** A POS round neck in Black M with `onHand` shirts, synced and published here. */
async function posShirt(onHand = 5): Promise<{ product: ProductRecord; m: VariantRecord }> {
  pos.product({ id: 'p1', code: 'RN1', name: 'Round neck', price: 15_000, cost: 8_000 });
  pos.variant({ id: 'v1', productId: 'p1', sku: SKU, size: 'M', onHand });
  await syncFromPos();
  let product = (await ProductModel.findOne({ 'pos.productId': 'p1' }).lean<ProductRecord>())!;
  product = await publish(product);
  return {
    product,
    m: (await VariantModel.findOne({ posSku: SKU, productId: product._id }).lean<VariantRecord>())!,
  };
}

async function publish(product: ProductRecord): Promise<ProductRecord> {
  // A POS shirt is in its POS category (Plain) already; a printed design is put there.
  if (!product.categoryId) {
    const plain = (await CategoryModel.findOne({
      posCategoryId: 'cat-plain',
    }).lean<CategoryRecord>())!;
    await catalogue.updateProduct(manager, product._id, { categoryId: plain._id.toString() });
  }
  for (const c of product.colours) {
    await catalogue.setColourPhotos(manager, product._id, c._id, [await readyPhoto()]);
  }
  return catalogue.setProductStatus(manager, product._id, 'PUBLISHED');
}

/** A cart with `items` for pickup, or for delivery (to a new zone) when `deliver`. */
async function cartWith(items: [VariantRecord, number][], deliver = false) {
  const { token } = await cart.createCart(meta);
  for (const [v, quantity] of items)
    await cart.addCartItem(token, { variantId: v._id.toHexString(), quantity }, meta);
  if (deliver) {
    const zone = await delivery.createZone(manager, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    });
    await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zone._id.toHexString() }, meta);
  } else {
    await cart.setCartDelivery(token, { method: 'PICKUP' }, meta);
  }
  return { token, total: (await cart.quoteCart(token)).total };
}

async function place(
  items: [VariantRecord, number][],
  method: 'ONLINE' | 'PAY_ON_DELIVERY' = 'PAY_ON_DELIVERY',
  extra: Record<string, unknown> = {},
  deliver = false,
) {
  const { token, total } = await cartWith(items, deliver);
  return orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: method,
      customer: { name: 'Asha Juma', phone: PHONE },
      expectedTotal: total,
      ...extra,
    },
    meta,
  );
}

const posStock = (sku = SKU) => {
  const v = pos.bySku(sku)!;
  return { onHand: v.onHand, reserved: v.reserved };
};
const here = async (v: VariantRecord) => {
  const now = (await VariantModel.findById(v._id).lean<VariantRecord>())!;
  return { onHand: now.onHand, reserved: now.reserved };
};
const reservationOf = async (order: OrderRecord) =>
  (await ReservationModel.findById(order.reservationId).lean())!;
const holdOf = async (order: OrderRecord) =>
  pos.holds.get((await reservationOf(order)).posRequestId!)!;
const reload = async (id: Types.ObjectId) => (await OrderModel.findById(id).lean<OrderRecord>())!;

/** A pay-on-delivery order confirmed with its SMS code. */
async function confirmedPod(items: [VariantRecord, number][], deliver = false) {
  const { order } = await place(
    items,
    'PAY_ON_DELIVERY',
    deliver ? { address: { area: 'Sinza, Kinondoni' } } : {},
    deliver,
  );
  const code = /\b(\d{6})\b/.exec(sms.inbox('+255712345678')[0]!.text)![1]!;
  return orders.confirmOrderPhone(order.publicCode, code, meta);
}

// --- checkout ---------------------------------------------------------------------------------

describe('checkout holds the shirts in the POS', () => {
  it('placeOrder holds them in the POS first; this shop shows the POS numbers at once', async () => {
    const { m } = await posShirt(5);
    const { order } = await place([[m, 2]]);
    const reservation = await reservationOf(order);
    expect(reservation.posRequestId).toMatch(/^w-[0-9a-f]{16}$/);
    expect(reservation.lines[0]).toMatchObject({ posSku: SKU, quantity: 2 });
    expect(await holdOf(order)).toMatchObject({
      status: 'HELD',
      lines: [{ sku: SKU, quantity: 2 }],
    });
    // The POS hold outlives this shop's (10 minutes) by 5.
    expect((await holdOf(order)).holdMinutes).toBe(15);
    expect(posStock()).toEqual({ onHand: 5, reserved: 2 });
    expect(await here(m)).toEqual({ onHand: 5, reserved: 2 });
  });

  it('the POS short: OUT_OF_STOCK, no order, nothing held anywhere', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 2]]);
    pos.tillSale(SKU, 4); // the till sold 4 meanwhile: 1 left
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'PAY_ON_DELIVERY',
          customer: { name: 'Asha', phone: PHONE },
          expectedTotal: total,
        },
        meta,
      ),
    ).rejects.toMatchObject({
      code: 'OUT_OF_STOCK',
      extensions: { details: { variantId: m._id.toHexString() } },
    });
    expect(await OrderModel.countDocuments()).toBe(0);
    expect(await ReservationModel.countDocuments()).toBe(0);
    expect(posStock()).toEqual({ onHand: 1, reserved: 0 });
  });

  it('the POS down: POS_UNAVAILABLE, no order, nothing held; the shop never sells from its copy', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 1]]);
    pos.mode = 'down';
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'PAY_ON_DELIVERY',
          customer: { name: 'Asha', phone: PHONE },
          expectedTotal: total,
        },
        meta,
      ),
    ).rejects.toMatchObject({
      code: 'POS_UNAVAILABLE',
      extensions: { details: { reason: 'UNREACHABLE' } },
    });
    expect(await OrderModel.countDocuments()).toBe(0);
    expect(await here(m)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('a hold whose answer was lost is given back: the till is not blocked until it expires', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 2]]);
    pos.loseNextHoldAnswer = true;
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'PAY_ON_DELIVERY',
          customer: { name: 'Asha', phone: PHONE },
          expectedTotal: total,
        },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'POS_UNAVAILABLE' });
    expect(await OrderModel.countDocuments()).toBe(0);
    // The POS took the hold, but the shop gave it straight back.
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
    expect(pos.requests.map((r) => r.op)).toContain('onlineRelease');
  });

  it('the POS down when holding: the release is queued for when it is back (it answers "nothing held")', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 1]]);
    pos.mode = 'down';
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'PAY_ON_DELIVERY',
          customer: { name: 'Asha', phone: PHONE },
          expectedTotal: total,
        },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'POS_UNAVAILABLE' });
    expect(await PosCallModel.countDocuments({ op: 'RELEASE' })).toBe(1);
    pos.mode = 'up';
    await sendPosCalls(new Date(Date.now() + 10 * 60_000));
    expect(await PosCallModel.countDocuments({ op: 'RELEASE', status: 'DONE' })).toBe(1);
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
  });

  it('done when: a failure after the POS hold leaves nothing held (the hold is given back)', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 2]]);
    // A wrong expected total fails inside the order transaction, after the POS hold.
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'PAY_ON_DELIVERY',
          customer: { name: 'Asha', phone: PHONE },
          expectedTotal: total + 1,
        },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
    expect([...pos.holds.values()].map((h) => h.status)).toEqual(['RELEASED']);
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await here(m)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('a repeated clientRequestId (even at once) makes one order and leaves one POS hold', async () => {
    const { m } = await posShirt(5);
    const { token, total } = await cartWith([[m, 2]]);
    const input = {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: 'PAY_ON_DELIVERY',
      customer: { name: 'Asha', phone: PHONE },
      expectedTotal: total,
    };
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => orders.placeOrder(input, meta)),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await OrderModel.countDocuments()).toBe(1);
    const held = [...pos.holds.values()].filter((h) => h.status === 'HELD');
    expect(held).toHaveLength(1);
    expect(posStock()).toEqual({ onHand: 5, reserved: 2 });
  });

  it('done when: 30 buyers at once for the last shirt make exactly one order', async () => {
    const { m } = await posShirt(1);
    const carts = await Promise.all(Array.from({ length: 30 }, () => cartWith([[m, 1]])));
    const results = await Promise.allSettled(
      carts.map(({ token, total }, i) =>
        orders.placeOrder(
          {
            cartToken: token,
            clientRequestId: randomUUID(),
            paymentMethod: 'PAY_ON_DELIVERY',
            customer: { name: 'Asha', phone: `07123450${String(i).padStart(2, '0')}` },
            expectedTotal: total,
          },
          { ip: `203.0.113.${i + 1}` },
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results
      .filter((r) => r.status === 'rejected')
      .map((r) => (r.reason as { code?: string }).code);
    expect(new Set(refused)).toEqual(new Set(['OUT_OF_STOCK']));
    expect(await OrderModel.countDocuments()).toBe(1);
    expect(posStock()).toEqual({ onHand: 1, reserved: 1 });
  });

  it('done when: the till and an online checkout racing for the last shirt never both get it', async () => {
    for (let round = 0; round < 5; round++) {
      pos.reset();
      for (const name of [
        'products',
        'variants',
        'orders',
        'stock_reservations',
        'pos_sync_state',
        'carts',
      ]) {
        await VariantModel.db.collection(name).deleteMany({});
      }
      await resetRateLimits();
      const { m } = await posShirt(1);
      const { token, total } = await cartWith([[m, 1]]);
      const [online, till] = await Promise.all([
        orders
          .placeOrder(
            {
              cartToken: token,
              clientRequestId: randomUUID(),
              paymentMethod: 'PAY_ON_DELIVERY',
              customer: { name: 'Asha', phone: PHONE },
              expectedTotal: total,
            },
            meta,
          )
          .then(
            () => true,
            () => false,
          ),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(pos.tillSale(SKU, 1)), round)),
      ]);
      expect(online !== till).toBe(true);
      expect(posStock().onHand - posStock().reserved).toBe(0);
    }
  });

  it('a printed design holds its plain shirt in the POS: one stock for both', async () => {
    const { product, m } = await posShirt(3);
    const design = await publish(
      await createPrintedProduct(manager, {
        baseProductId: product._id.toHexString(),
        name: { sw: 'Simba', en: 'Simba' },
        printFee: 7_000,
      }),
    );
    const dm = (await VariantModel.findOne({
      productId: design._id,
      size: 'M',
    }).lean<VariantRecord>())!;
    const { order } = await place([
      [m, 1],
      [dm, 2],
    ]);
    expect(await holdOf(order)).toMatchObject({ lines: [{ sku: SKU, quantity: 3 }] });
    // Both show the same POS stock: nothing left of either.
    expect(await here(m)).toEqual({ onHand: 3, reserved: 3 });
    expect(await here(dm)).toEqual({ onHand: 3, reserved: 3 });
    await expect(place([[dm, 1]])).rejects.toMatchObject({ code: 'OUT_OF_STOCK' });
  });
});

// --- the later steps --------------------------------------------------------------------------

describe("the order's steps go to the POS (outbox, in order, retried)", () => {
  it('confirm, ship: CONFIRM then SELL; the shirts leave the POS shelf', async () => {
    const { m } = await posShirt(5);
    const order = await confirmedPod([[m, 2]], true);
    expect(await PosCallModel.find().lean()).toEqual([
      expect.objectContaining({ op: 'CONFIRM', status: 'PENDING' }),
    ]);
    await processing.updateOrderStatus(manager, order._id, { status: 'PACKED' });
    await processing.updateOrderStatus(manager, order._id, { status: 'SHIPPED' });
    expect(await sendPosCalls()).toEqual({ sent: 2, failed: 0 });
    expect((await holdOf(order)).status).toBe('SOLD');
    expect(posStock()).toEqual({ onHand: 3, reserved: 0 });
    expect(await here(m)).toEqual({ onHand: 3, reserved: 0 });
    // Nothing more to send; the steps are done once.
    expect(await sendPosCalls()).toEqual({ sent: 0, failed: 0 });
    expect(pos.requests.filter((r) => r.op === 'onlineSell')).toHaveLength(1);
  });

  it('cancelled or expired: RELEASE gives the shirts back in the POS', async () => {
    const { m } = await posShirt(5);
    const cancelled = await confirmedPod([[m, 2]]);
    await processing.cancelOrder(manager, cancelled._id, 'Buyer changed their mind');
    const { order: expiring } = await place([[m, 1]]);
    await stock.releaseExpiredHolds(new Date(Date.now() + 11 * 60_000));
    expect((await reload(expiring._id)).status).toBe('EXPIRED');
    await sendPosCalls();
    expect((await holdOf(cancelled)).status).toBe('RELEASED');
    expect((await holdOf(expiring)).status).toBe('RELEASED');
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await here(m)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('a POS that is down keeps the steps waiting (in order) and sends them when it is back', async () => {
    const { m } = await posShirt(5);
    const order = await confirmedPod([[m, 2]]);
    await processing.cancelOrder(manager, order._id, 'Out of time');
    pos.mode = 'down';
    expect(await sendPosCalls()).toEqual({ sent: 0, failed: 0 });
    const waiting = await PosCallModel.find().sort({ createdAt: 1 }).lean();
    expect(waiting.map((c) => [c.op, c.status, c.attempts])).toEqual([
      ['CONFIRM', 'PENDING', 1],
      ['RELEASE', 'PENDING', 0], // waits for the CONFIRM before it
    ]);
    expect(waiting[0]!.lastError).toMatch(/unreachable/);
    pos.mode = 'up';
    const later = new Date(Date.now() + 10 * 60_000);
    await sendPosCalls(later);
    await sendPosCalls(later);
    expect(
      pos.requests
        .filter((r) => r.op === 'onlineConfirm' || r.op === 'onlineRelease')
        .map((r) => r.op),
    ).toEqual(['onlineConfirm', 'onlineRelease']);
    expect((await holdOf(order)).status).toBe('RELEASED');
  });

  it('a step the POS refuses is FAILED (not retried) and counted for staff in posSyncStatus', async () => {
    const { m } = await posShirt(2);
    const { order } = await place([[m, 2]]);
    // This shop's hold ran out while the POS's was still on; the POS then released it too and the
    // till sold the shirts before the phone confirmation reached the POS.
    const requestId = (await reservationOf(order)).posRequestId!;
    pos.holds.get(requestId)!.status = 'RELEASED';
    pos.bySku(SKU)!.reserved = 0;
    pos.tillSale(SKU, 2);
    await queuePosCall({ requestId, op: 'CONFIRM', reference: order.number }, null);
    expect((await posSyncStatus()).pendingCalls).toBe(1);
    expect(await sendPosCalls()).toEqual({ sent: 0, failed: 1 });
    expect(await PosCallModel.findOne().lean()).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(await posSyncStatus()).toMatchObject({ pendingCalls: 0, failedCalls: 1 });
    expect(await sendPosCalls(new Date(Date.now() + 3600_000))).toEqual({ sent: 0, failed: 0 });
  });

  it('review fix: steps queued in the same millisecond still go out in order', async () => {
    const { m } = await posShirt(5);
    const order = await confirmedPod([[m, 2]]);
    const requestId = (await reservationOf(order)).posRequestId!;
    await PosCallModel.deleteMany({});
    const at = new Date();
    // Inserted RELEASE first with the higher id would go out first without the tie-break.
    const [confirm, release] = [new Types.ObjectId(), new Types.ObjectId()];
    await PosCallModel.collection.insertMany([
      {
        _id: release,
        requestId,
        op: 'RELEASE',
        returnId: '',
        lines: [],
        reference: 'x',
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: at,
        lastError: null,
        doneAt: null,
        createdAt: at,
        updatedAt: at,
      },
      {
        _id: confirm,
        requestId,
        op: 'CONFIRM',
        returnId: '',
        lines: [],
        reference: 'x',
        status: 'PENDING',
        attempts: 0,
        nextAttemptAt: at,
        lastError: null,
        doneAt: null,
        createdAt: at,
        updatedAt: at,
      },
    ]);
    await sendPosCalls();
    await sendPosCalls();
    expect(
      pos.requests
        .filter((r) => r.op === 'onlineConfirm' || r.op === 'onlineRelease')
        .map((r) => r.op),
    ).toEqual(['onlineConfirm', 'onlineRelease']);
  });

  it('review fix: a returned plain shirt and design on it go back as one POS line', async () => {
    const { product, m } = await posShirt(5);
    const design = await publish(
      await createPrintedProduct(manager, {
        baseProductId: product._id.toHexString(),
        name: { sw: 'Simba', en: 'Simba' },
        printFee: 7_000,
      }),
    );
    const dm = (await VariantModel.findOne({
      productId: design._id,
      size: 'M',
    }).lean<VariantRecord>())!;
    const order = await confirmedPod(
      [
        [m, 1],
        [dm, 2],
      ],
      true,
    );
    for (const status of ['PACKED', 'SHIPPED', 'DELIVERY_FAILED', 'RETURNED']) {
      await processing.updateOrderStatus(manager, order._id, { status });
    }
    await processing.restockReturnedOrder(manager, order._id);
    const ret = (await PosCallModel.findOne({ op: 'RETURN' }).lean())!;
    expect(ret.lines.map(({ sku, quantity }) => ({ sku, quantity }))).toEqual([
      { sku: SKU, quantity: 3 },
    ]);
    await sendPosCalls();
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await here(dm)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('returned shirts marked sellable go back on the POS shelf (once), audited', async () => {
    const { m } = await posShirt(5);
    const order = await confirmedPod([[m, 2]], true);
    for (const status of ['PACKED', 'SHIPPED', 'DELIVERY_FAILED', 'RETURNED']) {
      await processing.updateOrderStatus(manager, order._id, { status });
    }
    await sendPosCalls();
    expect(posStock()).toEqual({ onHand: 3, reserved: 0 });
    await processing.restockReturnedOrder(manager, order._id);
    await sendPosCalls();
    expect(posStock()).toEqual({ onHand: 5, reserved: 0 });
    expect(await here(m)).toEqual({ onHand: 5, reserved: 0 });
    expect(await AuditEntryModel.findOne({ action: 'order.pos_return' }).lean()).toMatchObject({
      after: { lines: [{ sku: SKU, quantity: 2 }] },
    });
  });
});

describe('orders held here before the POS link', () => {
  it('review fix: their later steps never change the POS numbers here (and never fail)', async () => {
    const { m } = await posShirt(5);
    // Two orders held before the POS link: holds made here only (the POS never knew them).
    connectPos(null);
    const [old, other] = await withTransaction(async (s) => [
      await stock.reserveStock({ lines: [{ variantId: m._id, quantity: 2 }] }, s),
      await stock.reserveStock({ lines: [{ variantId: m._id, quantity: 1 }] }, s),
    ]);
    connectPos(pos.url);
    pos.change('v1', { onHand: 4 }); // the till sold one meanwhile
    await syncFromPos();
    expect(await here(m)).toEqual({ onHand: 4, reserved: 0 });
    // One cancelled, the other sold: nothing here moves, nothing is sent to the POS.
    await withTransaction(async (s) => {
      await stock.releaseReservation(old._id, ReleaseReason.CANCELLED, s);
      await stock.confirmReservation(other._id, s);
      await stock.commitReservation(other._id, s);
    });
    expect(await PosCallModel.countDocuments()).toBe(0);
    expect(await here(m)).toEqual({ onHand: 4, reserved: 0 });
  });
});

// --- late payments ----------------------------------------------------------------------------

describe('a payment after the hold expired', () => {
  async function expiredOnline(m: VariantRecord) {
    const { order } = await place([[m, 2]], 'ONLINE');
    const p = (await PaymentModel.findOne({ orderId: order._id }).lean<PaymentRecord>())!;
    await stock.releaseExpiredHolds(new Date(Date.now() + 11 * 60_000));
    await sendPosCalls();
    expect((await reload(order._id)).status).toBe('EXPIRED');
    return { order, p };
  }

  it('takes the shirts again in the POS (a new hold, confirmed): CONFIRMED', async () => {
    const { m } = await posShirt(5);
    const { order, p } = await expiredOnline(m);
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    expect(await payments.settleFromGateway(p.providerReference!)).toBe('SUCCEEDED_LATE');
    const revived = await reload(order._id);
    expect(revived.status).toBe('CONFIRMED');
    await sendPosCalls();
    const hold = await holdOf(revived);
    expect(hold.requestId).toMatch(/^late-/);
    expect(hold.status).toBe('CONFIRMED');
    expect(posStock()).toEqual({ onHand: 5, reserved: 2 });
  });

  it('the till sold them meanwhile: REFUND_DUE, and nothing stays held in the POS', async () => {
    const { m } = await posShirt(2);
    const { order, p } = await expiredOnline(m);
    pos.tillSale(SKU, 1);
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    expect(await payments.settleFromGateway(p.providerReference!)).toBe('REFUND_DUE');
    expect((await reload(order._id)).paymentStatus).toBe('REFUND_DUE');
    expect(posStock()).toEqual({ onHand: 1, reserved: 0 });
  });
});

// --- numbers ----------------------------------------------------------------------------------

describe('stock numbers from the POS', () => {
  it('an older answer arriving late never overwrites newer numbers', async () => {
    const { m } = await posShirt(5);
    const version = pos.bySku(SKU)!.stockVersion;
    await withTransaction((s) =>
      stock.applyPosNumbers({ id: 'v1', onHand: 99, reserved: 0, stockVersion: version - 1 }, s),
    );
    expect(await here(m)).toEqual({ onHand: 5, reserved: 0 });
    pos.change('v1', { onHand: 8 });
    await syncFromPos();
    expect(await here(m)).toEqual({ onHand: 8, reserved: 0 });
  });
});
