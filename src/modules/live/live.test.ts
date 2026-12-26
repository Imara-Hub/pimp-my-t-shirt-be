import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type ProductRecord, type VariantRecord } from '../catalogue/model.js';
import * as catalogue from '../catalogue/service.js';
import * as delivery from '../delivery/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import * as orders from '../orders/service.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import {
  LiveBuyerModel,
  LiveProductModel,
  LiveSessionModel,
  type LiveSessionRecord,
} from './model.js';
import * as live from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.60' };
let storage: LocalStorage;
let sms: ConsoleSms;
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;
let product: ProductRecord;
let m: VariantRecord;
let zoneId: string;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  setSms(undefined);
  setPayments(undefined);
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
    'notification_outbox',
    'live_sessions',
    'live_session_products',
    'live_buyer_units',
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  sms = new ConsoleSms(false);
  setSms(sms);
  gateway = new MockPaymentProvider('test-only-mock-payment-secret-0123456789');
  setPayments(gateway);
  manager = actorOf(await insertStaff('MANAGER'));
  ({ product, m } = await stockedProduct(manager, { onHand: 100, price: 25_000 }));
  zoneId = (
    await delivery.createZone(manager, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    })
  )._id.toHexString();
});

// --- helpers ----------------------------------------------------------------------------------

async function newSession(extra: Record<string, unknown> = {}, products?: unknown[]) {
  return live.createLiveSession(manager, {
    title: { sw: 'Live ya leo', en: 'Live today' },
    products: products ?? [{ productId: product._id.toHexString(), livePrice: 18_000, ...extra }],
  });
}

async function liveSession(extra: Record<string, unknown> = {}) {
  const s = await newSession(extra);
  return live.setLiveSessionStatus(manager, s._id, 'LIVE');
}

async function liveCart(code: string | null, quantity = 1, variant = m) {
  const { token } = await cart.createCart(meta);
  if (code) await cart.setCartLiveSession(token, code, meta);
  await cart.addCartItem(token, { variantId: variant._id.toHexString(), quantity }, meta);
  await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId }, meta);
  return token;
}

let phoneSeq = 0;
const nextPhone = () => `07${String(10_000_000 + ++phoneSeq).slice(-8)}`;

async function checkout(
  token: string,
  phone = nextPhone(),
  method: 'ONLINE' | 'PAY_ON_DELIVERY' = 'ONLINE',
) {
  const { total } = await cart.quoteCart(token);
  return orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: method,
      customer: { name: 'Asha', phone },
      address: { area: 'Sinza' },
      expectedTotal: total,
    },
    meta,
  );
}

const productRow = async (s: LiveSessionRecord) =>
  (await LiveProductModel.findOne({ sessionId: s._id, productId: product._id }).lean())!;

// --- creating and changing ---------------------------------------------------------------------

describe('createLiveSession / updateLiveSession', () => {
  it('a DRAFT with a 6-character code; audited', async () => {
    const s = await newSession({ quantityLimit: 10, maxPerBuyer: 2 });
    expect(s).toMatchObject({ status: 'DRAFT', payOnDeliveryEnabled: true, visits: 0 });
    expect(s.code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
    expect(await productRow(s)).toMatchObject({
      livePrice: 18_000,
      quantityLimit: 10,
      maxPerBuyer: 2,
      sold: 0,
    });
    const entry = await AuditEntryModel.findOne({ action: 'live.create' }).lean();
    expect(entry?.after).toMatchObject({ products: [{ livePrice: 18_000 }] });
  });

  it('refuses 3 products, the same product twice, an unknown product and an end before the start', async () => {
    const p = { productId: product._id.toHexString(), livePrice: 1 };
    await expect(newSession({}, [p, p])).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(newSession({}, [p, p, p])).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(newSession({}, [])).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(
      newSession({}, [{ productId: '0123456789abcdef01234567', livePrice: 1 }]),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(newSession({}, [{ ...p, livePrice: 0 }])).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(
      live.createLiveSession(manager, {
        title: { sw: 'a', en: 'a' },
        startsAt: '2030-01-02T00:00:00Z',
        endsAt: '2030-01-01T00:00:00Z',
        products: [p],
      }),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
      extensions: { details: { fields: { endsAt: 'must be after startsAt' } } },
    });
  });

  it('while LIVE: a new price applies to the next checkout, never to a placed order', async () => {
    const s = await liveSession();
    const first = await checkout(await liveCart(s.code));
    await live.updateLiveSession(manager, s._id, {
      products: [{ productId: product._id.toHexString(), livePrice: 15_000 }],
    });
    const second = await checkout(await liveCart(s.code));
    expect(first.order.lines[0]!.unitPrice).toBe(18_000);
    expect(second.order.lines[0]!.unitPrice).toBe(15_000);
    expect((await OrderModel.findById(first.order._id).lean())!.lines[0]!.unitPrice).toBe(18_000);
  });

  it('an ENDED session cannot change', async () => {
    const s = await liveSession();
    await live.setLiveSessionStatus(manager, s._id, 'ENDED');
    await expect(
      live.updateLiveSession(manager, s._id, { payOnDeliveryEnabled: false }),
    ).rejects.toMatchObject({
      code: 'LIVE_ENDED',
    });
  });
});

// --- statuses ------------------------------------------------------------------------------------

describe('setLiveSessionStatus', () => {
  it('only the listed changes; ENDED is final', async () => {
    const s = await liveSession();
    expect(s.startedAt).toBeInstanceOf(Date);
    await expect(live.setLiveSessionStatus(manager, s._id, 'DRAFT')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
    });
    const ended = await live.setLiveSessionStatus(manager, s._id, 'ENDED');
    expect(ended.endedAt).toBeInstanceOf(Date);
    for (const to of ['LIVE', 'DRAFT', 'SCHEDULED'] as const) {
      await expect(live.setLiveSessionStatus(manager, s._id, to)).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    }
  });

  it('scheduling needs a future start time', async () => {
    const s = await newSession();
    await expect(live.setLiveSessionStatus(manager, s._id, 'SCHEDULED')).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await live.updateLiveSession(manager, s._id, {
      startsAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect((await live.setLiveSessionStatus(manager, s._id, 'SCHEDULED')).status).toBe('SCHEDULED');
  });

  it('a product that is not published cannot go live', async () => {
    const s = await newSession();
    await catalogue.setProductStatus(manager, product._id, 'DRAFT');
    await expect(live.setLiveSessionStatus(manager, s._id, 'LIVE')).rejects.toMatchObject({
      code: 'LIVE_NOT_READY',
    });
  });

  it('only one session LIVE at a time, also when two start at once', async () => {
    const a = await newSession();
    const b = await newSession();
    const results = await Promise.allSettled([
      live.setLiveSessionStatus(manager, a._id, 'LIVE'),
      live.setLiveSessionStatus(manager, b._id, 'LIVE'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected')!;
    expect(rejected.reason).toMatchObject({ code: 'LIVE_ALREADY_RUNNING' });
    expect(await LiveSessionModel.countDocuments({ status: 'LIVE' })).toBe(1);
  });

  it('review fix: a scheduled session whose whole slot passed is ended by the job, not retried forever', async () => {
    const s = await newSession();
    const start = new Date(Date.now() + 60_000);
    await live.updateLiveSession(manager, s._id, {
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 60_000).toISOString(),
    });
    await live.setLiveSessionStatus(manager, s._id, 'SCHEDULED');
    expect(await live.runLiveSchedule(new Date(start.getTime() + 120_000))).toEqual({
      started: 0,
      ended: 1,
    });
    expect((await LiveSessionModel.findById(s._id).lean())!.status).toBe('ENDED');
  });

  it('review fix: a product in a hidden category cannot go live, and is not on the link', async () => {
    const s = await newSession();
    await catalogue.updateCategory(manager, product.categoryId, { active: false });
    await expect(live.setLiveSessionStatus(manager, s._id, 'LIVE')).rejects.toMatchObject({
      code: 'LIVE_NOT_READY',
    });
    await catalogue.updateCategory(manager, product.categoryId, { active: true });
    await live.setLiveSessionStatus(manager, s._id, 'LIVE');
    await catalogue.updateCategory(manager, product.categoryId, { active: false });
    expect((await live.liveLink(s.code)).products[0]!.product).toBeNull();
  });

  it('the job starts a scheduled session at its time and ends one at its end time', async () => {
    const s = await newSession();
    const start = new Date(Date.now() + 60_000);
    await live.updateLiveSession(manager, s._id, {
      startsAt: start.toISOString(),
      endsAt: new Date(start.getTime() + 3600_000).toISOString(),
    });
    await live.setLiveSessionStatus(manager, s._id, 'SCHEDULED');
    expect(await live.runLiveSchedule(new Date())).toEqual({ started: 0, ended: 0 });
    expect(await live.runLiveSchedule(new Date(start.getTime() + 1000))).toEqual({
      started: 1,
      ended: 0,
    });
    expect(await live.runLiveSchedule(new Date(start.getTime() + 3601_000))).toEqual({
      started: 0,
      ended: 1,
    });
    expect((await LiveSessionModel.findById(s._id).lean())!.status).toBe('ENDED');
  });
});

// --- prices --------------------------------------------------------------------------------------

describe('live prices', () => {
  it('a cart from the link gets the live price while LIVE; the order is TIKTOK_LIVE with the price locked', async () => {
    const s = await liveSession();
    const token = await liveCart(s.code, 2);
    const quote = await cart.quoteCart(token);
    expect(quote.lines[0]).toMatchObject({ unitPrice: 18_000, live: true, lineTotal: 36_000 });
    expect(quote.live?.session.code).toBe(s.code);
    const { order } = await checkout(token);
    expect(order).toMatchObject({ channel: 'TIKTOK_LIVE', subtotal: 36_000 });
    expect(order.liveSessionId?.equals(s._id)).toBe(true);
    expect(order.lines[0]).toMatchObject({ unitPrice: 18_000, live: true });
    expect((await productRow(s)).sold).toBe(2);

    await live.setLiveSessionStatus(manager, s._id, 'ENDED');
    expect((await OrderModel.findById(order._id).lean())!.lines[0]!.unitPrice).toBe(18_000);
  });

  it('a cart without the link, or another product, pays the normal price on the WEB channel', async () => {
    const s = await liveSession();
    const other = await stockedProduct(manager, { onHand: 10, price: 30_000 });
    const plain = await checkout(await liveCart(null));
    expect(plain.order).toMatchObject({ channel: 'WEB', liveSessionId: null });
    expect(plain.order.lines[0]).toMatchObject({ unitPrice: 25_000, live: false });
    const notInSession = await checkout(await liveCart(s.code, 1, other.m));
    expect(notInSession.order).toMatchObject({ channel: 'WEB', subtotal: 30_000 });
  });

  it('an ended session gives normal prices: the quote shows the change; the link shows ended, never an error', async () => {
    const s = await liveSession();
    const token = await liveCart(s.code);
    await live.setLiveSessionStatus(manager, s._id, 'ENDED');
    const quote = await cart.quoteCart(token);
    expect(quote.lines[0]).toMatchObject({ unitPrice: 25_000, live: false });
    expect(quote.issues.map((i) => i.code)).toEqual(['PRICE_CHANGED']);
    expect(quote.live).toBeNull();
    const link = await live.openLiveLink(s.code, meta);
    expect(link).toMatchObject({ isLive: false, ended: true });
    expect(link.products[0]).toMatchObject({ livePrice: null, soldOut: false });
    expect(link.products[0]!.product?._id.equals(product._id)).toBe(true);
    // A new cart can still be linked to the ended session: normal prices.
    const late = await liveCart(s.code);
    expect((await cart.quoteCart(late)).lines[0]).toMatchObject({ unitPrice: 25_000, live: false });
  });

  it('an expired session (end time passed, job not run yet) cannot give the live price', async () => {
    const s = await liveSession();
    const token = await liveCart(s.code);
    const offer = (await live.liveOffer(s._id))!;
    await LiveSessionModel.collection.updateOne(
      { _id: s._id },
      { $set: { endsAt: new Date(Date.now() - 1000) } },
    );
    expect((await cart.quoteCart(token)).lines[0]).toMatchObject({
      unitPrice: 25_000,
      live: false,
    });
    expect(await live.currentLive()).toBeNull();
    expect((await live.liveLink(s.code)).ended).toBe(true);
    // A checkout that quoted just before the end is refused, not given the live price.
    await expect(
      VariantModel.db.transaction((session) =>
        live.takeLiveUnits(
          offer,
          [{ productId: product._id, quantity: 1 }],
          '+255710000001',
          session,
        ),
      ),
    ).rejects.toMatchObject({ code: 'LIVE_ENDED' });
  });

  it('ending the session while buyers check out: no order placed after the end gets the live price', async () => {
    const s = await liveSession();
    const carts = await Promise.all(Array.from({ length: 12 }, () => liveCart(s.code)));
    const results = await Promise.allSettled([
      ...carts.slice(0, 6).map((t) => checkout(t)),
      live.setLiveSessionStatus(manager, s._id, 'ENDED'),
      ...carts.slice(6).map((t) => checkout(t)),
    ]);
    const ended = (await LiveSessionModel.findById(s._id).lean())!;
    expect(ended.status).toBe('ENDED');
    const placed = await OrderModel.find({ liveSessionId: s._id }).lean<OrderRecord[]>();
    // Every live order committed before the end did; the rest were refused or re-priced.
    for (const o of placed)
      expect(o.createdAt.getTime()).toBeLessThanOrEqual(ended.endedAt!.getTime());
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(['LIVE_ENDED', 'CART_NOT_READY', 'PRICE_CHANGED']).toContain(
          (r.reason as { code?: string }).code,
        );
      }
    }
    const row = await productRow(s);
    expect(row).toMatchObject({ closed: true, sold: placed.length });
    // A checkout that read the session before the end is refused.
    const offer = { session: { ...s }, products: new Map() };
    await expect(
      VariantModel.db.transaction((session) =>
        live.takeLiveUnits(
          offer,
          [{ productId: product._id, quantity: 1 }],
          '+255710000002',
          session,
        ),
      ),
    ).rejects.toMatchObject({ code: 'LIVE_ENDED' });
  });

  it('pay on delivery switched off for the session: live lines can only be paid online', async () => {
    const s = await newSession();
    await live.updateLiveSession(manager, s._id, { payOnDeliveryEnabled: false });
    await live.setLiveSessionStatus(manager, s._id, 'LIVE');
    expect((await cart.quoteCart(await liveCart(s.code))).paymentMethods).toEqual(['ONLINE']);
    expect((await cart.quoteCart(await liveCart(null))).paymentMethods).toEqual([
      'ONLINE',
      'PAY_ON_DELIVERY',
    ]);
    await expect(
      checkout(await liveCart(s.code), nextPhone(), 'PAY_ON_DELIVERY'),
    ).rejects.toMatchObject({
      code: 'PAYMENT_METHOD_UNAVAILABLE',
    });
  });
});

// --- limits ----------------------------------------------------------------------------------------

describe('live quantity and per-buyer limits', () => {
  it('done when: 20 parallel buyers cannot exceed a live limit of 3', async () => {
    const s = await liveSession({ quantityLimit: 3 });
    const tokens = await Promise.all(Array.from({ length: 20 }, () => liveCart(s.code)));
    const results = await Promise.allSettled(tokens.map((t) => checkout(t)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(3);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(['LIVE_SOLD_OUT', 'CART_NOT_READY']).toContain((r.reason as { code: string }).code);
      }
    }
    expect((await productRow(s)).sold).toBe(3);
    expect(await OrderModel.countDocuments({ liveSessionId: s._id })).toBe(3);
    // Every failed checkout left no stock reserved.
    expect((await VariantModel.findById(m._id).lean())!.reserved).toBe(3);
  });

  it('the quote warns when fewer are left at the live price; a sold-out link says so', async () => {
    const s = await liveSession({ quantityLimit: 2 });
    const token = await liveCart(s.code, 3);
    const quote = await cart.quoteCart(token);
    expect(quote.issues).toEqual([
      expect.objectContaining({ code: 'LIVE_SOLD_OUT', quantityLeft: 2 }),
    ]);
    expect(quote.readyForCheckout).toBe(false);
    await checkout(await liveCart(s.code, 2));
    expect((await live.liveLink(s.code)).products[0]!.soldOut).toBe(true);
  });

  it('done when: one phone cannot pass maxPerBuyer, also in parallel', async () => {
    const s = await liveSession({ maxPerBuyer: 2 });
    const phone = '0712000001';
    await checkout(await liveCart(s.code, 1), phone);
    const tokens = await Promise.all([1, 2, 3].map(() => liveCart(s.code, 1)));
    const results = await Promise.allSettled(tokens.map((t) => checkout(t, phone)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({
      code: 'LIVE_BUYER_LIMIT',
      extensions: { details: { max: 2, bought: 2 } },
    });
    // Another phone can still buy.
    await checkout(await liveCart(s.code, 2));
  });

  it('expired and cancelled orders give their live units back', async () => {
    const s = await liveSession({ quantityLimit: 2, maxPerBuyer: 2 });
    const phone = '0712000002';
    const a = await checkout(await liveCart(s.code, 1), phone);
    const b = await checkout(await liveCart(s.code, 1), phone);
    expect((await productRow(s)).sold).toBe(2);

    // a expires (hold released by the job).
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    expect((await OrderModel.findById(a.order._id).lean())!.status).toBe('EXPIRED');
    expect((await OrderModel.findById(b.order._id).lean())!.status).toBe('EXPIRED');
    expect((await productRow(s)).sold).toBe(0);
    expect((await LiveBuyerModel.findOne({ sessionId: s._id }).lean())!.units).toBe(0);

    // c is confirmed (pay on delivery) and then cancelled.
    const c = await checkout(await liveCart(s.code, 2), phone, 'PAY_ON_DELIVERY');
    const code = /\b(\d{6})\b/.exec(sms.inbox('+255712000002')[0]!.text)![1]!;
    await orders.confirmOrderPhone(c.order.publicCode, code, meta);
    expect((await productRow(s)).sold).toBe(2);
    await processing.cancelOrder(manager, c.order._id, 'Buyer changed mind');
    expect((await productRow(s)).sold).toBe(0);
    await checkout(await liveCart(s.code, 2), phone); // the units are free again
  });

  it('a payment arriving after expiry takes the live units again', async () => {
    const s = await liveSession({ quantityLimit: 5 });
    const { order } = await checkout(await liveCart(s.code, 2));
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    expect((await productRow(s)).sold).toBe(0);
    const p = (await PaymentModel.findOne({ orderId: order._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    expect((await OrderModel.findById(order._id).lean<OrderRecord>())!.status).toBe('CONFIRMED');
    expect((await productRow(s)).sold).toBe(2);
  });

  it('a limit lowered below what is sold leaves nothing at the live price', async () => {
    const s = await liveSession({ quantityLimit: 5 });
    await checkout(await liveCart(s.code, 3));
    await live.updateLiveSession(manager, s._id, {
      products: [{ productId: product._id.toHexString(), livePrice: 18_000, quantityLimit: 2 }],
    });
    expect(live.liveLeft(await productRow(s))).toBe(0);
    await expect(checkout(await liveCart(s.code))).rejects.toMatchObject({
      code: 'CART_NOT_READY',
    });
  });
});

// --- public link and results ---------------------------------------------------------------------

describe('links and results', () => {
  it('currentLive and links: drafts are not found, codes are forgiving', async () => {
    expect(await live.currentLive()).toBeNull();
    const s = await newSession();
    await expect(live.liveLink(s.code)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await live.setLiveSessionStatus(manager, s._id, 'LIVE');
    expect((await live.currentLive())?.session.code).toBe(s.code);
    const link = await live.liveLink(
      ` ${s.code.toLowerCase().slice(0, 3)}-${s.code.slice(3).toLowerCase()} `,
    );
    expect(link).toMatchObject({ isLive: true, ended: false });
    expect(link.products[0]).toMatchObject({ livePrice: 18_000, soldOut: false });
    await expect(live.liveLink('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('results: visits, orders, units, revenue, paid and unpaid', async () => {
    const s = await liveSession();
    await live.openLiveLink(s.code, meta);
    await live.openLiveLink(s.code, meta);
    const paid = await checkout(await liveCart(s.code, 2));
    await checkout(await liveCart(s.code, 1));
    const p = (await PaymentModel.findOne({ orderId: paid.order._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    await checkout(await liveCart(null)); // not a live order
    const results = await live.liveResults(
      (await LiveSessionModel.findById(s._id).lean<LiveSessionRecord>())!,
    );
    expect(results).toEqual({
      visits: 2,
      ordersPlaced: 2,
      orders: 2,
      units: 3,
      revenue: 41_000 + 23_000,
      paidRevenue: 41_000,
      unpaidRevenue: 23_000,
    });
  });

  it('GraphQL: public link has no cost or counts; staff need MANAGER', async () => {
    const s = await liveSession({ quantityLimit: 10 });
    const res = await gql<{ openLiveLink: { code: string; offers: { livePrice: number }[] } }>(
      app,
      'mutation O($c: String!) { openLiveLink(code: $c) { code isLive ended offers { livePrice soldOut maxPerBuyer product { slug } } } }',
      { c: s.code },
    );
    expect(res.body.data?.openLiveLink.offers[0]!.livePrice).toBe(18_000);
    expect(JSON.stringify(res.body)).not.toMatch(/cost|9000|sold"|quantityLimit/);
    const clerk = (await loginAs(app, (await insertStaff('ORDER_STAFF')).email)).accessToken;
    const boss = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const q =
      'query S($id: ID!) { liveSession(id: $id) { code products { livePrice sold left product { slug } } results { visits orders } } }';
    expect(errorCode(await gql(app, q, { id: s._id.toHexString() }, { token: clerk }))).toBe(
      'FORBIDDEN',
    );
    const staff = await gql<{
      liveSession: { products: { left: number }[]; results: { visits: number } };
    }>(app, q, { id: s._id.toHexString() }, { token: boss });
    expect(staff.body.data?.liveSession).toMatchObject({
      products: [{ left: 10 }],
      results: { visits: 1 },
    });
  });
});
