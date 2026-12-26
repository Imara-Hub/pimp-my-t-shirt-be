import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setPayments } from '../../providers/payment/index.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { VariantModel } from '../../modules/catalogue/model.js';
import { CustomOrderModel } from '../../modules/custom-orders/model.js';
import { OrderModel } from '../../modules/orders/model.js';
import * as catalogue from '../../modules/catalogue/service.js';
import * as content from '../../modules/content/service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';
import { seedDemo, type DemoSummary } from './seed.js';

let storage: LocalStorage;
let summary: DemoSummary;
// Shorter than the 8-60 days finished custom orders would take: they must still fit inside.
const DAYS = 6;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
  setSms(new ConsoleSms(false));
  setPayments(new MockPaymentProvider('test-only-mock-payment-secret-0123456789'));
  const owner = actorOf(await insertStaff('OWNER'));
  summary = await seedDemo(owner, {
    orders: 60,
    days: DAYS,
    customOrders: 8,
    seed: 7,
    productLimit: 6,
    staffPassword: 'demo-staff-password-for-tests-only',
    log: () => undefined,
  });
}, 600_000);

afterAll(async () => {
  setSms(undefined);
  setPayments(undefined);
  await removeTempStorage(storage);
  await disconnectTestDb();
});

describe('yarn seed:demo', () => {
  it('makes a shop: products with photos, home banners, sections and pages', async () => {
    expect(summary.products).toBeGreaterThanOrEqual(6);
    expect(summary.photos).toBeGreaterThan(summary.products);
    const shop = await catalogue.listPublicProducts({ first: 50 });
    expect(shop.edges.length).toBeGreaterThanOrEqual(5);
    expect(shop.edges.every((e) => e.node.colours.some((c) => c.photos.length > 0))).toBe(true);
    expect((await content.homeBanners()).length).toBeGreaterThanOrEqual(3);
    expect((await content.homeSections()).length).toBeGreaterThan(0);
    expect((await content.publishedInfoPages()).length).toBe(6);
  });

  it('places most of the orders it plans, through checkout, over the chosen days', async () => {
    expect(summary.orders).toBeGreaterThanOrEqual(50);
    // Review fix: live orders were refused as PRICE_CHANGED (items added before the live link).
    expect(summary.liveOrders).toBeGreaterThan(0);
    expect(summary.skipped.PRICE_CHANGED ?? 0).toBe(0);
    const skipped = Object.values(summary.skipped).reduce((n, k) => n + k, 0);
    expect(skipped).toBeLessThanOrEqual((summary.orders + summary.liveOrders) / 5);
    const all = await OrderModel.find().lean();
    const oldest = Date.now() - (DAYS + 1) * 24 * 60 * 60 * 1000;
    expect(
      all.every((o) => o.createdAt.getTime() <= Date.now() && o.createdAt.getTime() >= oldest),
    ).toBe(true);
    const statuses = new Set(all.map((o) => o.status));
    for (const s of ['DELIVERED', 'PICKED_UP', 'CONFIRMED', 'CANCELLED'])
      expect(statuses).toContain(s);
    expect(all.some((o) => o.channel === 'TIKTOK_LIVE')).toBe(true);
  });

  it('keeps the money and stock rules: handed-over orders are paid, stock never negative', async () => {
    const handedOver = await OrderModel.find({
      status: { $in: ['DELIVERED', 'PICKED_UP'] },
    }).lean();
    expect(handedOver.length).toBeGreaterThan(0);
    for (const o of handedOver) expect(o.amountPaid).toBeGreaterThanOrEqual(o.total);
    for (const v of await VariantModel.find().lean()) {
      expect(v.reserved).toBeGreaterThanOrEqual(0);
      expect(v.onHand).toBeGreaterThanOrEqual(v.reserved);
    }
  });

  it('sends nothing: every message is marked sent, carts are gone', async () => {
    const db = OrderModel.db;
    expect(await db.collection('notification_outbox').countDocuments({ status: 'PENDING' })).toBe(
      0,
    );
    expect(await db.collection('carts').countDocuments()).toBe(0);
  });

  it('review fix: a paid custom order was submitted before its shop order was placed', async () => {
    const paid = await CustomOrderModel.find({ orderId: { $ne: null } }).lean();
    expect(paid.length).toBeGreaterThan(0);
    for (const c of paid) {
      const order = (await OrderModel.findById(c.orderId).lean())!;
      expect(c.createdAt.getTime()).toBeLessThanOrEqual(order.createdAt.getTime());
    }
  });

  it('makes custom orders at several steps', async () => {
    // Each one is made, or refused by the API with its code (e.g. no stock left for the shirt).
    const refused = Object.entries(summary.skipped)
      .filter(([k]) => k.startsWith('custom:'))
      .reduce((n, [, v]) => n + v, 0);
    expect(summary.customOrders + refused).toBe(8);
    expect(summary.customOrders).toBeGreaterThanOrEqual(4);
    const steps = new Set((await CustomOrderModel.find().lean()).map((c) => c.status));
    expect(steps.size).toBeGreaterThanOrEqual(3);
  });
});
