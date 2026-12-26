import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { ORDER_TRANSITIONS, OrderStatus } from '../../shared/orders.js';
import { AuditEntryModel } from '../audit/model.js';
import { CartModel } from '../cart/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as catalogue from '../catalogue/service.js';
import { CustomerModel, PhoneConfirmationModel } from '../customers/model.js';
import * as delivery from '../delivery/service.js';
import { updateSettings } from '../settings/service.js';
import { StaffModel } from '../staff/model.js';
import { ReservationModel, StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { CheckoutClaimModel, CHECKOUT_CLAIM_MS, OrderModel } from './model.js';
import * as orders from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.20' };
const PHONE = '+255712345678';
let storage: LocalStorage;
let sms: ConsoleSms;
let actor: ReturnType<typeof actorOf>;
let owner: ReturnType<typeof actorOf>;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  setSms(undefined);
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
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  sms = new ConsoleSms(false);
  setSms(sms);
  actor = actorOf(await insertStaff('MANAGER'));
  owner = actorOf(await insertStaff('OWNER'));
});
afterEach(() => vi.restoreAllMocks());

// --- helpers ----------------------------------------------------------------------------------

const zone = (fee = 5_000, extra: Record<string, unknown> = {}) =>
  delivery.createZone(actor, {
    name: { sw: 'Dar', en: 'Dar' },
    fee,
    estimatedDays: { min: 1, max: 2 },
    ...extra,
  });

/** A cart with `items`, delivering to `zoneId` (or pickup). Returns its token and quoted total. */
async function readyCart(items: [VariantRecord, number][], zoneId: Types.ObjectId | null) {
  const { token } = await cart.createCart(meta);
  for (const [v, quantity] of items)
    await cart.addCartItem(token, { variantId: v._id.toHexString(), quantity }, meta);
  await cart.setCartDelivery(
    token,
    zoneId ? { method: 'DELIVERY', zoneId: zoneId.toHexString() } : { method: 'PICKUP' },
    meta,
  );
  return { token, total: (await cart.quoteCart(token)).total };
}

const ADDRESS = { area: 'Sinza, Kinondoni', landmark: 'Near the market' };

function orderInput(token: string, total: number, extra: Record<string, unknown> = {}) {
  return {
    cartToken: token,
    clientRequestId: randomUUID(),
    paymentMethod: 'ONLINE',
    customer: { name: 'Asha Juma', phone: '0712 345 678' },
    address: ADDRESS,
    expectedTotal: total,
    ...extra,
  };
}

const levels = async (v: VariantRecord) => {
  const now = (await VariantModel.findById(v._id).lean())!;
  return { onHand: now.onHand, reserved: now.reserved };
};

const lastCode = () => /\b(\d{6})\b/.exec(sms.inbox(PHONE)[0]!.text)![1]!;

// --- done when --------------------------------------------------------------------------------

describe('done when: a repeated clientRequestId creates one order', () => {
  it('sent again later, it returns the first order', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const { token, total } = await readyCart([[m, 2]], z._id);
    const input = orderInput(token, total);
    const first = await orders.placeOrder(input, meta);
    const again = await orders.placeOrder(input, meta);
    expect([first.created, again.created]).toEqual([true, false]);
    expect(again.order._id.equals(first.order._id)).toBe(true);
    expect(await OrderModel.countDocuments()).toBe(1);
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 2 });
  });

  it('sent 10 times at once, it still makes one order and one hold', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const { token, total } = await readyCart([[m, 3]], z._id);
    const input = orderInput(token, total);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => orders.placeOrder(input, meta)),
    );
    const placed = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    // A double click never shows an error: every request gets the one order back.
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(new Set(placed.map((p) => p.order._id.toHexString())).size).toBe(1);
    expect(placed.filter((p) => p.created)).toHaveLength(1);
    expect(await OrderModel.countDocuments()).toBe(1);
    expect(await ReservationModel.countDocuments()).toBe(1);
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 3 });
  });

  it('a repeat that waited too long for the first request gets CHECKOUT_IN_PROGRESS (send it again), not a refusal', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const { token, total } = await readyCart([[m, 1]], z._id);
    const input = orderInput(token, total);
    // Another request is still placing this checkout (e.g. a slow live checkout): its claim stays
    // fresh, so it is not taken over, while the clock runs fast and this request's wait runs out.
    await CheckoutClaimModel.create({
      _id: input.clientRequestId,
      at: new Date(Date.now() + 100 * CHECKOUT_CLAIM_MS),
    });
    const start = Date.now();
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => start + calls++ * (CHECKOUT_CLAIM_MS / 2));
    await expect(orders.placeOrder(input, meta)).rejects.toMatchObject({
      code: 'CHECKOUT_IN_PROGRESS',
    });
    vi.restoreAllMocks();
    // Sent again once the first one is done, the same id goes ahead.
    await CheckoutClaimModel.deleteOne({ _id: input.clientRequestId });
    expect((await orders.placeOrder(input, meta)).created).toBe(true);
  });

  it('the same id from another cart is refused, not answered with the other order', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const a = await readyCart([[m, 1]], z._id);
    const b = await readyCart([[m, 1]], z._id);
    const input = orderInput(a.token, a.total);
    await orders.placeOrder(input, meta);
    await expect(
      orders.placeOrder(
        { ...orderInput(b.token, b.total), clientRequestId: input.clientRequestId },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'REQUEST_ID_REUSED' });
  });
});

describe('done when: any failure leaves no reserved stock', () => {
  const failures: [string, () => void][] = [
    [
      'creating the order',
      () => vi.spyOn(OrderModel, 'create').mockRejectedValueOnce(new Error('disk full')),
    ],
    [
      'recording the customer',
      () =>
        vi.spyOn(CustomerModel, 'findOneAndUpdate').mockImplementationOnce(() => {
          throw new Error('disk full');
        }),
    ],
    [
      'starting the phone confirmation',
      () =>
        vi.spyOn(PhoneConfirmationModel, 'create').mockRejectedValueOnce(new Error('disk full')),
    ],
    [
      'emptying the cart',
      () => vi.spyOn(CartModel, 'deleteOne').mockRejectedValueOnce(new Error('disk full')),
    ],
  ];
  for (const [step, inject] of failures) {
    it(`a failure while ${step} rolls everything back`, async () => {
      const { m, l } = await stockedProduct(actor);
      const z = await zone();
      const { token, total } = await readyCart(
        [
          [m, 2],
          [l, 1],
        ],
        z._id,
      );
      inject();
      await expect(
        orders.placeOrder(orderInput(token, total, { paymentMethod: 'PAY_ON_DELIVERY' }), meta),
      ).rejects.toThrow('disk full');
      expect([await levels(m), await levels(l)]).toEqual([
        { onHand: 10, reserved: 0 },
        { onHand: 10, reserved: 0 },
      ]);
      expect(await ReservationModel.countDocuments()).toBe(0);
      expect(await StockMovementModel.countDocuments({ type: 'RESERVE' })).toBe(0);
      expect(await OrderModel.countDocuments()).toBe(0);
      expect(await CustomerModel.countDocuments()).toBe(0);
      expect(await PhoneConfirmationModel.countDocuments()).toBe(0);
      expect(sms.inbox(PHONE)).toHaveLength(0);
      // The cart is untouched, and the next try works and gets the first order number.
      vi.restoreAllMocks();
      const placed = await orders.placeOrder(orderInput(token, total), meta);
      expect(placed.order.number).toBe('W-000001');
    });
  }

  it('one line out of stock reserves none of the others', async () => {
    const { m, l } = await stockedProduct(actor, { onHand: 2 });
    const z = await zone();
    const { token, total } = await readyCart(
      [
        [m, 2],
        [l, 2],
      ],
      z._id,
    );
    await stock.writeOffStock(actor, {
      variantId: l._id.toHexString(),
      quantity: 1,
      reason: 'DAMAGED',
    });
    // The cart now has an issue, so the buyer must quote again first.
    await expect(orders.placeOrder(orderInput(token, total), meta)).rejects.toMatchObject({
      code: 'CART_NOT_READY',
    });
    expect(await levels(m)).toEqual({ onHand: 2, reserved: 0 });
  });

  it('50 buyers for the last shirt: one order, 49 refused as out of stock, nothing else held', async () => {
    const { m } = await stockedProduct(actor, { onHand: 1 });
    const carts = [];
    for (let i = 0; i < 50; i++) carts.push(await readyCart([[m, 1]], null));
    const results = await Promise.allSettled(
      carts.map((c, i) =>
        orders.placeOrder(orderInput(c.token, c.total), { ip: `198.51.100.${i}` }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      // Racing the winner: refused by the reservation. After it: the re-quote already sees none left.
      if (r.status === 'rejected') {
        const e = r.reason as { code: string; extensions: { details?: { issues?: string[] } } };
        const outOfStock =
          e.code === 'OUT_OF_STOCK' ||
          (e.code === 'CART_NOT_READY' && e.extensions.details?.issues?.includes('OUT_OF_STOCK'));
        expect(outOfStock, JSON.stringify(e)).toBe(true);
      }
    }
    expect(await levels(m)).toEqual({ onHand: 1, reserved: 1 });
    expect(await OrderModel.countDocuments()).toBe(1);
  });
});

// --- checkout rules ---------------------------------------------------------------------------

describe('placeOrder', () => {
  it('creates a PENDING order with snapshots, numbers, a hold and the customer, and empties the cart', async () => {
    const { product, m } = await stockedProduct(actor);
    const z = await zone(5_000);
    const { token, total } = await readyCart([[m, 2]], z._id);
    expect(total).toBe(55_000);
    const { order, created, codeSent } = await orders.placeOrder(orderInput(token, total), meta);
    expect([created, codeSent]).toEqual([true, false]);
    expect(order).toMatchObject({
      number: 'W-000001',
      channel: 'WEB',
      status: 'PENDING',
      paymentStatus: 'PENDING', // the mobile-money prompt went out (Feature 11)
      paymentMethod: 'ONLINE',
      customer: { name: 'Asha Juma', phone: PHONE, email: null },
      subtotal: 50_000,
      discount: 0,
      deliveryFee: 5_000,
      total: 55_000,
      amountPaid: 0,
      phoneConfirmationId: null,
      delivery: {
        method: 'DELIVERY',
        zoneName: { sw: 'Dar', en: 'Dar' },
        fee: 5_000,
        address: {
          area: 'Sinza, Kinondoni',
          street: null,
          landmark: 'Near the market',
          notes: null,
        },
      },
    });
    expect(order.publicCode).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    expect(order.lines).toEqual([
      expect.objectContaining({
        sku: m.sku,
        size: 'M',
        unitPrice: 25_000,
        unitCost: 9_000,
        quantity: 2,
        lineTotal: 50_000,
      }),
    ]);
    const holdMinutes = (order.holdExpiresAt.getTime() - order.createdAt.getTime()) / 60_000;
    expect(holdMinutes).toBeCloseTo(10, 0);
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 2 });
    expect(await CartModel.countDocuments()).toBe(0);
    expect(await CustomerModel.findOne().lean()).toMatchObject({ phone: PHONE, orderCount: 1 });

    // Snapshots: later edits never change the order (rule 3).
    await catalogue.updateProduct(actor, product._id, {
      price: 30_000,
      name: { sw: 'Mpya', en: 'New' },
    });
    await delivery.updateZone(actor, z._id, { fee: 9_000, name: { sw: 'X', en: 'X' } });
    const stored = await orders.getOrder(order._id);
    expect([
      stored.lines[0]!.unitPrice,
      stored.lines[0]!.productName.en,
      stored.deliveryFee,
      stored.delivery.zoneName!.en,
    ]).toEqual([25_000, 'Classic Tee', 5_000, 'Dar']);

    // The next order gets the next number.
    const next = await readyCart([[m, 1]], z._id);
    expect((await orders.placeOrder(orderInput(next.token, next.total), meta)).order.number).toBe(
      'W-000002',
    );
  });

  it('refuses a total the buyer did not see', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone(5_000);
    const { token, total } = await readyCart([[m, 1]], z._id);
    // The delivery fee changed after the quote: still ready, but not the total the buyer saw.
    await delivery.updateZone(actor, z._id, { fee: 6_000 });
    await expect(orders.placeOrder(orderInput(token, total), meta)).rejects.toMatchObject({
      code: 'PRICE_CHANGED',
      extensions: { details: { total: total + 1_000 } },
    });
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 0 });
    await orders.placeOrder(orderInput(token, total + 1_000), meta);
  });

  it('refuses a cart with unaccepted price changes, or without a delivery option', async () => {
    const { product, m } = await stockedProduct(actor);
    const z = await zone();
    const { token, total } = await readyCart([[m, 1]], z._id);
    await catalogue.updateProduct(actor, product._id, { price: 26_000 });
    await expect(orders.placeOrder(orderInput(token, total), meta)).rejects.toMatchObject({
      code: 'CART_NOT_READY',
      extensions: { details: { issues: ['PRICE_CHANGED'] } },
    });
    const bare = (await cart.createCart(meta)).token;
    await cart.addCartItem(bare, { variantId: m._id.toHexString(), quantity: 1 }, meta);
    await expect(orders.placeOrder(orderInput(bare, 26_000), meta)).rejects.toMatchObject({
      code: 'CART_NOT_READY',
      extensions: { details: { deliveryChosen: false } },
    });
  });

  it('refuses pay on delivery where it is not allowed', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone(5_000, { payOnDelivery: false });
    const { token, total } = await readyCart([[m, 1]], z._id);
    await expect(
      orders.placeOrder(orderInput(token, total, { paymentMethod: 'PAY_ON_DELIVERY' }), meta),
    ).rejects.toMatchObject({ code: 'PAYMENT_METHOD_UNAVAILABLE' });
    await updateSettings(owner, { payOnDeliveryMaxAmount: 20_000 });
    const pickup = await readyCart([[m, 1]], null);
    await expect(
      orders.placeOrder(
        orderInput(pickup.token, pickup.total, { paymentMethod: 'PAY_ON_DELIVERY' }),
        meta,
      ),
    ).rejects.toMatchObject({ code: 'PAYMENT_METHOD_UNAVAILABLE' });
  });

  it('delivery needs an address; pickup keeps the shop address instead', async () => {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const a = await readyCart([[m, 1]], z._id);
    await expect(
      orders.placeOrder(orderInput(a.token, a.total, { address: null }), meta),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
      extensions: { details: { fields: { address: expect.any(String) as unknown } } },
    });
    await updateSettings(owner, { pickupAddress: { sw: 'Kariakoo', en: 'Kariakoo' } });
    const p = await readyCart([[m, 1]], null);
    const { order } = await orders.placeOrder(orderInput(p.token, p.total), meta);
    expect(order.delivery).toMatchObject({
      method: 'PICKUP',
      fee: 0,
      address: null,
      pickupAddress: { en: 'Kariakoo' },
    });
  });

  it('refuses bad buyer details', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    for (const customer of [
      { name: 'Asha', phone: '+254712345678' },
      { name: '', phone: PHONE },
      { name: 'Asha', phone: PHONE, email: 'nope' },
    ]) {
      await expect(
        orders.placeOrder(orderInput(token, total, { customer }), meta),
      ).rejects.toMatchObject({
        code: 'BAD_USER_INPUT',
      });
    }
  });

  it('checkouts are rate-limited per IP', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    const ip = { ip: '198.51.100.99' };
    for (let i = 0; i < 60; i++) {
      await orders.placeOrder(orderInput('x'.repeat(40), 0), ip).catch(() => undefined);
    }
    await expect(orders.placeOrder(orderInput(token, total), ip)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });
});

// --- pay on delivery --------------------------------------------------------------------------

describe('pay on delivery', () => {
  async function podOrder() {
    const { m } = await stockedProduct(actor);
    const z = await zone();
    const { token, total } = await readyCart([[m, 2]], z._id);
    const placed = await orders.placeOrder(
      orderInput(token, total, { paymentMethod: 'PAY_ON_DELIVERY' }),
      meta,
    );
    return { ...placed, m };
  }

  it('the SMS code confirms the order and its stock; payment stays UNPAID', async () => {
    const { order, codeSent, m } = await podOrder();
    expect(codeSent).toBe(true);
    expect(sms.inbox(PHONE)).toHaveLength(1);
    await expect(orders.confirmOrderPhone(order.publicCode, '000000', meta)).rejects.toMatchObject({
      code: expect.stringMatching(/CODE_INVALID|CODE_ATTEMPTS_EXCEEDED/) as unknown,
    });
    // Any case, with the dash.
    const code = lastCode();
    const pretty = `${order.publicCode.slice(0, 4)}-${order.publicCode.slice(4)}`.toLowerCase();
    const confirmed = await orders.confirmOrderPhone(pretty, code, meta);
    expect(confirmed).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'UNPAID' });
    expect(confirmed.confirmedAt).toBeInstanceOf(Date);
    expect(confirmed.statusHistory.map((h) => [h.from, h.to, h.by])).toEqual([
      [null, 'PENDING', 'BUYER'],
      ['PENDING', 'CONFIRMED', 'BUYER'],
    ]);
    expect(await ReservationModel.findById(order.reservationId).lean()).toMatchObject({
      status: 'CONFIRMED',
      expiresAt: null,
    });
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 2 });
    // Confirming again returns it; the expiry job no longer touches it.
    expect((await orders.confirmOrderPhone(order.publicCode, code, meta)).status).toBe('CONFIRMED');
    await stock.releaseExpiredHolds(new Date(Date.now() + 3_600_000));
    expect((await orders.getOrder(order._id)).status).toBe('CONFIRMED');
  });

  it('an order whose hold ran out cannot be confirmed', async () => {
    const { order, m } = await podOrder();
    const code = lastCode();
    await ReservationModel.updateOne(
      { _id: order.reservationId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    await stock.releaseExpiredHolds();
    expect(await orders.getOrder(order._id)).toMatchObject({ status: 'EXPIRED' });
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 0 });
    await expect(orders.confirmOrderPhone(order.publicCode, code, meta)).rejects.toMatchObject({
      code: 'ORDER_EXPIRED',
    });
    await expect(orders.resendOrderCode(order.publicCode, PHONE, meta)).rejects.toMatchObject({
      code: 'ORDER_EXPIRED',
    });
  });

  it('a new code can be sent, and the old one stops working', async () => {
    const { order } = await podOrder();
    await PhoneConfirmationModel.updateOne(
      {},
      { $set: { lastSentAt: new Date(Date.now() - 61_000) } },
    );
    await orders.resendOrderCode(order.publicCode, PHONE, meta);
    expect(sms.inbox(PHONE)).toHaveLength(2);
    expect((await orders.confirmOrderPhone(order.publicCode, lastCode(), meta)).status).toBe(
      'CONFIRMED',
    );
  });

  it('a new code needs the order phone too: the answer shows the order (review fix)', async () => {
    const { order } = await podOrder();
    await PhoneConfirmationModel.updateOne(
      {},
      { $set: { lastSentAt: new Date(Date.now() - 61_000) } },
    );
    await expect(
      orders.resendOrderCode(order.publicCode, '0799999999', meta),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(sms.inbox(PHONE)).toHaveLength(1);
  });

  it('if the SMS fails, the order still stands and the buyer asks for a new code', async () => {
    setSms({ send: () => Promise.reject(new Error('gateway down')) });
    const { order, created, codeSent } = await podOrder();
    expect([created, codeSent, order.status]).toEqual([true, false, 'PENDING']);
  });

  it('online orders need no code', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    const { order } = await orders.placeOrder(orderInput(token, total), meta);
    await expect(orders.confirmOrderPhone(order.publicCode, '123456', meta)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});

// --- expiry and the state machine -------------------------------------------------------------

describe('order status', () => {
  it('an unpaid order expires with its hold, in the same transaction', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 3]], null);
    const { order } = await orders.placeOrder(orderInput(token, total), meta);
    await stock.releaseExpiredHolds(new Date(Date.now() + 11 * 60_000));
    const expired = await orders.getOrder(order._id);
    expect(expired).toMatchObject({ status: 'EXPIRED' });
    expect(expired.expiredAt).toBeInstanceOf(Date);
    expect(expired.statusHistory.at(-1)).toMatchObject({
      from: 'PENDING',
      to: 'EXPIRED',
      by: 'SYSTEM',
    });
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 0 });
  });

  it('if marking the order fails, the hold is not released either', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 3]], null);
    const { order } = await orders.placeOrder(orderInput(token, total), meta);
    vi.spyOn(OrderModel, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'));
    const result = await stock.releaseExpiredHolds(new Date(Date.now() + 11 * 60_000));
    expect(result).toEqual({ released: 0, failed: 1 });
    expect((await orders.getOrder(order._id)).status).toBe('PENDING');
    expect(await levels(m)).toEqual({ onHand: 10, reserved: 3 });
  });

  it('every change not in the table is refused', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    const { order } = await orders.placeOrder(orderInput(token, total), meta);
    const all = Object.values(OrderStatus);
    for (const to of all) {
      if (ORDER_TRANSITIONS.PENDING.includes(to)) continue;
      await expect(
        withTransaction((s) => orders.moveOrder(order._id, to, 'SYSTEM', s)),
        `PENDING -> ${to}`,
      ).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
        extensions: { details: { from: 'PENDING', to } },
      });
    }
    // Terminal statuses go nowhere.
    for (const s of ['DELIVERED', 'PICKED_UP', 'CANCELLED', 'RETURNED'] as const) {
      expect(ORDER_TRANSITIONS[s]).toEqual([]);
    }
  });
});

// --- tracking and GraphQL ---------------------------------------------------------------------

describe('tracking and GraphQL', () => {
  it('tracking needs both the public code and the phone', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    const { order } = await orders.placeOrder(orderInput(token, total), meta);
    expect(
      (await orders.trackOrder(order.publicCode.toLowerCase(), '0712345678', meta))._id.equals(
        order._id,
      ),
    ).toBe(true);
    for (const [code, phone] of [
      [order.publicCode, '0712345679'],
      ['AAAAAAAA', '0712345678'],
      [order.publicCode, 'nope'],
      ['', ''],
    ]) {
      await expect(orders.trackOrder(code, phone, meta)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
  });

  it('a database failure during tracking is not reported as NOT_FOUND', async () => {
    vi.spyOn(OrderModel, 'findOne').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(orders.trackOrder('AAAAAAAA', '0712345678', meta)).rejects.toThrow('disk full');
  });

  it('the public order shows no costs and no internal ids; staff see the rest', async () => {
    const { m } = await stockedProduct(actor);
    const { token, total } = await readyCart([[m, 1]], null);
    const placed = await gql<{ placeOrder: { order: Record<string, unknown>; created: boolean } }>(
      app,
      `mutation P($input: PlaceOrderInput!) { placeOrder(input: $input) { created codeSent order {
        publicCode status paymentStatus paymentMethod phoneConfirmationRequired holdExpiresAt customerName total
        lines { productName { en } size unitPrice quantity lineTotal } delivery { method fee } } } }`,
      {
        input: {
          ...orderInput(token, total, { paymentMethod: 'PAY_ON_DELIVERY' }),
          language: 'EN',
        },
      },
    );
    expect(placed.body.errors).toBeUndefined();
    const pub = placed.body.data!.placeOrder.order;
    expect(pub).toMatchObject({
      status: 'PENDING',
      phoneConfirmationRequired: true,
      customerName: 'Asha Juma',
      total: 25_000,
    });
    expect(pub.publicCode).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    expect(JSON.stringify(placed.body)).not.toMatch(/unitCost|9000|reservation|W-0/);
    expect(sms.inbox(PHONE)[0]!.text).toMatch(/your confirmation code/);

    const asManager = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const staffView = await gql<{
      orderByNumber: { number: string; lines: { unitCost: number }[]; customer: { phone: string } };
    }>(
      app,
      '{ orderByNumber(number: "w-000001") { number customer { phone } lines { unitCost } } }',
      {},
      { token: asManager },
    );
    expect(staffView.body.data!.orderByNumber).toEqual({
      number: 'W-000001',
      customer: { phone: PHONE },
      lines: [{ unitCost: 9_000 }],
    });

    const printer = (await loginAs(app, (await insertStaff('PRINT_OPERATOR')).email)).accessToken;
    expect(
      errorCode(
        await gql(app, '{ orderByNumber(number: "W-000001") { number } }', {}, { token: printer }),
      ),
    ).toBe('FORBIDDEN');

    const customer = (await CustomerModel.findOne().lean())!;
    const history = await gql<{ customer: { orders: { number: string }[] } }>(
      app,
      'query C($id: ID!) { customer(id: $id) { orders { number status } } }',
      { id: customer._id.toHexString() },
      { token: asManager },
    );
    expect(history.body.data!.customer.orders).toEqual([{ number: 'W-000001', status: 'PENDING' }]);
  });
});
