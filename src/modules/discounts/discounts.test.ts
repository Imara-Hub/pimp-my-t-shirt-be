import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type ProductRecord, type VariantRecord } from '../catalogue/model.js';
import * as delivery from '../delivery/service.js';
import * as live from '../live/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import * as orders from '../orders/service.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { DiscountCodeModel, DiscountPhoneUseModel, type DiscountCodeRecord } from './model.js';
import * as discounts from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';

const app = createApp();
const meta = { ip: '203.0.113.70' };
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;
let product: ProductRecord;
let m: VariantRecord;
let zoneId: string;

beforeAll(connectTestDb);
afterAll(async () => {
  setSms(undefined);
  setPayments(undefined);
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
    'notification_outbox',
    'live_sessions',
    'live_session_products',
    'live_buyer_units',
    'discount_codes',
    'discount_phone_uses',
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  setSms(new ConsoleSms(false));
  gateway = new MockPaymentProvider('test-only-mock-payment-secret-0123456789');
  setPayments(gateway);
  manager = actorOf(await insertStaff('MANAGER'));
  ({ product, m } = await stockedProduct(manager, { onHand: 200, price: 25_000 }));
  zoneId = (
    await delivery.createZone(manager, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    })
  )._id.toHexString();
});

// --- helpers ----------------------------------------------------------------------------------

const newCode = (extra: Record<string, unknown> = {}) =>
  discounts.createDiscount(manager, { code: 'SAVE10', type: 'PERCENT', value: 10, ...extra });

async function cartWith(quantity = 1, code: string | null = null, liveCode: string | null = null) {
  const { token } = await cart.createCart(meta);
  if (liveCode) await cart.setCartLiveSession(token, liveCode, meta);
  await cart.addCartItem(token, { variantId: m._id.toHexString(), quantity }, meta);
  await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId }, meta);
  if (code) await cart.setCartDiscount(token, code, meta);
  return token;
}

let phoneSeq = 0;
const nextPhone = () => `07${String(20_000_000 + ++phoneSeq).slice(-8)}`;

async function checkout(token: string, phone = nextPhone()) {
  const { total } = await cart.quoteCart(token);
  return orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: 'ONLINE',
      customer: { name: 'Asha', phone },
      address: { area: 'Sinza' },
      expectedTotal: total,
    },
    meta,
  );
}

const usesOf = async (id: unknown) =>
  (await DiscountCodeModel.findById(id).lean<DiscountCodeRecord>())!.uses;

// --- the amount -------------------------------------------------------------------------------

describe('amounts', () => {
  it('a percent rounds down to whole shillings; a fixed amount never passes the items', () => {
    expect(discounts.discountAmount({ type: 'PERCENT', value: 15 }, 33_333)).toBe(4_999);
    expect(discounts.discountAmount({ type: 'PERCENT', value: 100 }, 25_000)).toBe(25_000);
    expect(discounts.discountAmount({ type: 'FIXED', value: 5_000 }, 25_000)).toBe(5_000);
    expect(discounts.discountAmount({ type: 'FIXED', value: 90_000 }, 25_000)).toBe(25_000);
    expect(discounts.discountAmount({ type: 'FIXED', value: 5_000 }, 0)).toBe(0);
  });

  it('the quote takes the discount off the items, the delivery fee stays', async () => {
    await newCode();
    const q = await cart.quoteCart(await cartWith(2, 'save10'));
    expect(q).toMatchObject({ subtotal: 50_000, discount: 5_000, total: 50_000 });
    expect(q.cart.discountCode).toBe('SAVE10');
  });

  it('the order keeps the discount and the code as a snapshot', async () => {
    const d = await newCode({ type: 'FIXED', value: 3_000 });
    const { order } = await checkout(await cartWith(1, 'SAVE10'));
    expect(order).toMatchObject({
      subtotal: 25_000,
      discount: 3_000,
      deliveryFee: 5_000,
      total: 27_000,
      discountCode: 'SAVE10',
    });
    expect(order.discountId!.equals(d._id)).toBe(true);
    // Later edits never change the order.
    await discounts.updateDiscount(manager, d._id, { value: 9_000 });
    const after = (await OrderModel.findById(order._id).lean<OrderRecord>())!;
    expect([after.discount, after.total]).toEqual([3_000, 27_000]);
  });

  it('a total sent before a code was added is refused (PRICE_CHANGED)', async () => {
    await newCode();
    const token = await cartWith(1);
    const { total } = await cart.quoteCart(token);
    await cart.setCartDiscount(token, 'SAVE10', meta);
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'ONLINE',
          customer: { name: 'Asha', phone: nextPhone() },
          address: { area: 'Sinza' },
          expectedTotal: total,
        },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'PRICE_CHANGED' });
  });
});

// --- when a code can be used ----------------------------------------------------------------

describe('rules', () => {
  const refused = (reason: string, extra: Record<string, unknown> = {}) => ({
    code: 'DISCOUNT_UNAVAILABLE',
    extensions: { details: { reason, ...extra } },
  });

  it('unknown, switched off, not started, ended and below the minimum are refused', async () => {
    const token = await cartWith(1);
    await expect(cart.setCartDiscount(token, 'NOPE', meta)).rejects.toMatchObject(
      refused('NOT_FOUND'),
    );
    await newCode({ code: 'OFF', active: false });
    await expect(cart.setCartDiscount(token, 'OFF', meta)).rejects.toMatchObject(
      refused('INACTIVE'),
    );
    await newCode({ code: 'LATER', startsAt: new Date(Date.now() + 3600_000) });
    await expect(cart.setCartDiscount(token, 'LATER', meta)).rejects.toMatchObject(
      refused('NOT_STARTED'),
    );
    await newCode({
      code: 'GONE',
      startsAt: new Date(Date.now() - 7200_000),
      endsAt: new Date(Date.now() - 3600_000),
    });
    await expect(cart.setCartDiscount(token, 'GONE', meta)).rejects.toMatchObject(refused('ENDED'));
    await newCode({ code: 'BIG', minOrderAmount: 50_000 });
    await expect(cart.setCartDiscount(token, 'BIG', meta)).rejects.toMatchObject(
      refused('BELOW_MINIMUM', { minOrderAmount: 50_000 }),
    );
    expect((await cart.quoteCart(token)).cart.discountCode).toBeNull();
  });

  it('a code that stops working shows as a cart issue and blocks checkout until removed', async () => {
    const d = await newCode();
    const token = await cartWith(1, 'SAVE10');
    await discounts.updateDiscount(manager, d._id, { active: false });
    const q = await cart.quoteCart(token);
    expect(q.discount).toBe(0);
    expect(q.readyForCheckout).toBe(false);
    expect(q.issues).toEqual([
      expect.objectContaining({ code: 'DISCOUNT_UNAVAILABLE', discountRefusal: 'INACTIVE' }),
    ]);
    await cart.setCartDiscount(token, null, meta);
    expect((await cart.quoteCart(token)).readyForCheckout).toBe(true);
  });

  it('a code put on an empty cart is kept and applies once items are added', async () => {
    await newCode();
    const { token } = await cart.createCart(meta);
    await cart.setCartDiscount(token, 'SAVE10', meta);
    await cart.addCartItem(token, { variantId: m._id.toHexString(), quantity: 1 }, meta);
    expect(await cart.quoteCart(token)).toMatchObject({ discount: 2_500, issues: [] });
  });

  it('removing items below the minimum turns the discount off with an issue', async () => {
    await newCode({ minOrderAmount: 50_000 });
    const token = await cartWith(2, 'SAVE10');
    await cart.setCartItemQuantity(token, { variantId: m._id.toHexString(), quantity: 1 }, meta);
    const q = await cart.quoteCart(token);
    expect(q.discount).toBe(0);
    expect(q.issues[0]).toMatchObject({ discountRefusal: 'BELOW_MINIMUM' });
  });

  it('input: bad codes, a percent over 100, end before start, a taken code', async () => {
    await expect(newCode({ code: 'a b' })).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(newCode({ value: 101 })).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(
      newCode({ startsAt: new Date('2027-02-01'), endsAt: new Date('2027-01-01') }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    const d = await newCode();
    await expect(newCode({ code: 'save10' })).rejects.toMatchObject({
      code: 'DISCOUNT_CODE_TAKEN',
    });
    // An update is checked against the code as it will be.
    await expect(discounts.updateDiscount(manager, d._id, { value: 150 })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
      extensions: { details: { fields: { value: 'a percent is at most 100' } } },
    });
    const fixed = await discounts.updateDiscount(manager, d._id, { type: 'FIXED', value: 150 });
    expect(fixed).toMatchObject({ type: 'FIXED', value: 150 });
  });

  it('creating and changing a code are audited', async () => {
    const d = await newCode();
    await discounts.updateDiscount(manager, d._id, { value: 20 });
    const entries = await AuditEntryModel.find({ entityId: d._id.toHexString() })
      .sort({ _id: 1 })
      .lean();
    expect(entries.map((e) => e.action)).toEqual(['discount.create', 'discount.update']);
    expect(entries[1]).toMatchObject({ before: { value: 10 }, after: { value: 20 } });
  });

  it('codes tried on carts are limited per IP', async () => {
    const token = await cartWith(1);
    const other = { ip: '203.0.113.71' };
    for (let i = 0; i < 60; i++) {
      await cart.setCartDiscount(token, `GUESS${i}`, other).catch(() => undefined);
    }
    await expect(cart.setCartDiscount(token, 'GUESS', other)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });
});

// --- live prices --------------------------------------------------------------------------------

describe('live sessions', () => {
  async function liveNow(extra: Record<string, unknown> = {}) {
    const s = await live.createLiveSession(manager, {
      title: { sw: 'Live', en: 'Live' },
      products: [{ productId: product._id.toHexString(), livePrice: 18_000 }],
      ...extra,
    });
    return live.setLiveSessionStatus(manager, s._id, 'LIVE');
  }

  it('a code does not lower live prices unless the session allows it', async () => {
    await newCode();
    const s = await liveNow();
    const token = await cartWith(1, null, s.code);
    await expect(cart.setCartDiscount(token, 'SAVE10', meta)).rejects.toMatchObject({
      code: 'DISCOUNT_UNAVAILABLE',
      extensions: { details: { reason: 'NOT_FOR_LIVE' } },
    });

    await live.updateLiveSession(manager, s._id, { discountsAllowed: true });
    await cart.setCartDiscount(token, 'SAVE10', meta);
    expect(await cart.quoteCart(token)).toMatchObject({ subtotal: 18_000, discount: 1_800 });

    // Switched off again while in the cart: an issue, not a silent price.
    await live.updateLiveSession(manager, s._id, { discountsAllowed: false });
    const q = await cart.quoteCart(token);
    expect([q.discount, q.readyForCheckout]).toEqual([0, false]);
    expect(q.issues[0]).toMatchObject({ discountRefusal: 'NOT_FOR_LIVE' });
  });

  it('in a cart with live and normal items, only the normal ones are discounted', async () => {
    await newCode();
    const other = await stockedProduct(manager, { onHand: 10, price: 30_000 });
    const s = await liveNow();
    const token = await cartWith(1, null, s.code);
    await cart.addCartItem(token, { variantId: other.m._id.toHexString(), quantity: 1 }, meta);
    await cart.setCartDiscount(token, 'SAVE10', meta);
    expect(await cart.quoteCart(token)).toMatchObject({ subtotal: 48_000, discount: 3_000 });
  });

  it('the minimum counts every item, live ones too', async () => {
    await newCode({ minOrderAmount: 40_000 });
    const other = await stockedProduct(manager, { onHand: 10, price: 30_000 });
    const s = await liveNow();
    const token = await cartWith(1, null, s.code);
    await cart.addCartItem(token, { variantId: other.m._id.toHexString(), quantity: 1 }, meta);
    await cart.setCartDiscount(token, 'SAVE10', meta);
    expect((await cart.quoteCart(token)).discount).toBe(3_000);
  });
});

// --- uses ---------------------------------------------------------------------------------------

describe('uses', () => {
  it('parallel orders cannot exceed the usage limit', async () => {
    const d = await newCode({ maxUses: 3 });
    const tokens = await Promise.all(Array.from({ length: 12 }, () => cartWith(1, 'SAVE10')));
    const results = await Promise.allSettled(tokens.map((t) => checkout(t)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(3);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { code: string }).code).toMatch(/CART_NOT_READY|DISCOUNT_UNAVAILABLE/);
      }
    }
    expect(await usesOf(d._id)).toBe(3);
    expect(await OrderModel.countDocuments({ discountId: d._id })).toBe(3);
    // A refused checkout reserved nothing.
    const v = (await VariantModel.findById(m._id).lean<VariantRecord>())!;
    expect(v.reserved).toBe(3);
  });

  it('parallel orders from one phone cannot exceed the per-phone limit', async () => {
    const d = await newCode({ maxUsesPerPhone: 1 });
    const phone = '0712300001';
    const tokens = await Promise.all(Array.from({ length: 6 }, () => cartWith(1, 'SAVE10')));
    const results = await Promise.allSettled(tokens.map((t) => checkout(t, phone)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((r) => r.status === 'rejected');
    for (const r of refused) {
      expect(r.reason).toMatchObject({
        code: 'DISCOUNT_LIMIT_REACHED',
        extensions: { details: { max: 1 } },
      });
    }
    expect(await usesOf(d._id)).toBe(1);
    expect((await DiscountPhoneUseModel.findOne({ discountId: d._id }).lean())!).toMatchObject({
      phone: '+255712300001',
      uses: 1,
    });
    // Another phone still can.
    await checkout(await cartWith(1, 'SAVE10'));
    expect(await usesOf(d._id)).toBe(2);
  });

  it('an expired order gives its use back; a payment after expiry takes it again', async () => {
    const d = await newCode({ maxUses: 1, maxUsesPerPhone: 1 });
    const phone = '0712300002';
    const { order } = await checkout(await cartWith(1, 'SAVE10'), phone);
    expect(await usesOf(d._id)).toBe(1);
    await expect(cartWith(1, 'SAVE10')).rejects.toMatchObject({
      code: 'DISCOUNT_UNAVAILABLE',
      extensions: { details: { reason: 'USED_UP' } },
    });

    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    expect((await OrderModel.findById(order._id).lean<OrderRecord>())!.status).toBe('EXPIRED');
    expect(await usesOf(d._id)).toBe(0);
    expect((await DiscountPhoneUseModel.findOne({ discountId: d._id }).lean())!.uses).toBe(0);

    // The buyer paid anyway: the order comes back with its price, and its use.
    const p = (await PaymentModel.findOne({ orderId: order._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    const back = (await OrderModel.findById(order._id).lean<OrderRecord>())!;
    expect([back.status, back.paymentStatus, back.discount]).toEqual(['CONFIRMED', 'PAID', 2_500]);
    expect(await usesOf(d._id)).toBe(1);
  });

  it('a cancelled order gives its use back once', async () => {
    const d = await newCode({ maxUses: 1 });
    const { order } = await checkout(await cartWith(1, 'SAVE10'));
    const p = (await PaymentModel.findOne({ orderId: order._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    await processing.cancelOrder(manager, order._id, 'Out of the area');
    expect(await usesOf(d._id)).toBe(0);
    await checkout(await cartWith(1, 'SAVE10'));
    expect(await usesOf(d._id)).toBe(1);
  });

  it('a repeated clientRequestId counts one use', async () => {
    const d = await newCode();
    const token = await cartWith(1, 'SAVE10');
    const { total } = await cart.quoteCart(token);
    const input = {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: 'ONLINE' as const,
      customer: { name: 'Asha', phone: nextPhone() },
      address: { area: 'Sinza' },
      expectedTotal: total,
    };
    await Promise.all([orders.placeOrder(input, meta), orders.placeOrder(input, meta)]);
    expect(await usesOf(d._id)).toBe(1);
  });
});

// --- GraphQL -----------------------------------------------------------------------------------

describe('GraphQL', () => {
  const CREATE = `mutation C($input: CreateDiscountInput!) {
    createDiscountCode(input: $input) { id code type value uses active }
  }`;
  const LIST = '{ discountCodes { edges { node { code } } } }';

  it('staff manage codes (MANAGER); others are refused', async () => {
    const boss = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const res = await gql<{ createDiscountCode: { code: string; uses: number } }>(
      app,
      CREATE,
      { input: { code: 'karibu', type: 'FIXED', value: 2000 } },
      { token: boss },
    );
    expect(res.body.data?.createDiscountCode).toMatchObject({ code: 'KARIBU', uses: 0 });
    const list = await gql<{ discountCodes: { edges: unknown[] } }>(app, LIST, {}, { token: boss });
    expect(list.body.data?.discountCodes.edges).toHaveLength(1);

    const clerk = (await loginAs(app, (await insertStaff('ORDER_STAFF')).email)).accessToken;
    expect(errorCode(await gql(app, LIST, {}, { token: clerk }))).toBe('FORBIDDEN');
    expect(
      errorCode(await gql(app, CREATE, { input: { code: 'X1X', type: 'FIXED', value: 1 } })),
    ).toBe('UNAUTHENTICATED');
  });

  it('the buyer sees the discount in the quote and nothing about the code itself', async () => {
    await newCode({ maxUses: 50 });
    const token = await cartWith(1);
    const res = await gql<{ setCartDiscount: unknown }>(
      app,
      `mutation D($token: String!) { setCartDiscount(token: $token, code: "save10") {
        subtotal discount discountCode total issues { code discountRefusal } } }`,
      { token },
    );
    expect(res.body.data?.setCartDiscount).toEqual({
      subtotal: 25_000,
      discount: 2_500,
      discountCode: 'SAVE10',
      total: 27_500,
      issues: [],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/maxUses|uses/);
  });

  it('a code that stops working comes back over GraphQL as an issue, not an error', async () => {
    const d = await newCode();
    const token = await cartWith(1, 'SAVE10');
    await discounts.updateDiscount(manager, d._id, { active: false });
    const res = await gql<{ quoteCart: unknown }>(
      app,
      `query Q($token: String!) { quoteCart(token: $token) {
        discount readyForCheckout issues { code variantId discountRefusal } } }`,
      { token },
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.quoteCart).toEqual({
      discount: 0,
      readyForCheckout: false,
      issues: [{ code: 'DISCOUNT_UNAVAILABLE', variantId: null, discountRefusal: 'INACTIVE' }],
    });
  });
});
