import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setPayments } from '../../providers/payment/index.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { ProductModel, VariantModel } from '../../modules/catalogue/model.js';
import { OrderModel } from '../../modules/orders/model.js';
import * as catalogue from '../../modules/catalogue/service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { connectPos, FakePos } from '../../../test/helpers/fake-pos.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';
import { seedDemo, type DemoSummary } from './seed.js';

const pos = new FakePos();
let storage: LocalStorage;
let summary: DemoSummary;

beforeAll(async () => {
  await connectTestDb();
  await pos.start();
  // A small POS: a plain round neck, an oversized, and a V-neck switched off.
  const grid = {
    colours: [
      ['Black', 'BLACK'],
      ['White', 'WHITE'],
    ] as const,
    sizes: ['M', 'L', 'XL'],
    onHand: 40,
  };
  pos.shirt({ id: 'p1', code: 'RN1', name: 'Round neck', price: 15_000, cost: 8_000 }, grid);
  pos.shirt({ id: 'p2', code: 'OV1', name: 'Oversized', type: 'OVERSIZED', price: 25_000 }, grid);
  pos.shirt({ id: 'p3', code: 'VN1', name: 'V-neck', type: 'V_NECK', active: false }, grid);
  connectPos(pos.url);
  storage = await useTempStorage();
  setSms(new ConsoleSms(false));
  setPayments(new MockPaymentProvider('test-only-mock-payment-secret-0123456789'));
  summary = await seedDemo(actorOf(await insertStaff('OWNER')), {
    orders: 25,
    days: 6,
    customOrders: 3,
    seed: 7,
    staffPassword: null,
    log: () => undefined,
  });
}, 600_000);

afterAll(async () => {
  connectPos(null);
  setSms(undefined);
  setPayments(undefined);
  await pos.stop();
  await removeTempStorage(storage);
  await disconnectTestDb();
});

describe('yarn seed:demo with the POS connected', () => {
  it('sells the POS products (POS names and prices) and printed designs on the round neck', async () => {
    const shop = await catalogue.listPublicProducts({ first: 50 });
    const names = shop.edges.map((e) => e.node.name.en);
    expect(names).toEqual(expect.arrayContaining(['Round neck', 'Oversized']));
    expect(names).not.toContain('V-neck');
    const designs = await ProductModel.find({ printBaseProductId: { $ne: null } }).lean();
    expect(designs.length).toBeGreaterThan(0);
    const base = (await ProductModel.findOne({ 'pos.productId': 'p1' }).lean())!;
    for (const d of designs) {
      expect(d.printBaseProductId!.equals(base._id)).toBe(true);
      expect(d.price).toBe(15_000 + d.printFee!);
    }
    // Nothing the POS does not have: no demo-only products.
    const others = await ProductModel.countDocuments({ pos: null, printBaseProductId: null });
    expect(others).toBe(0);
  });

  it('places no orders: they would hold and sell stock in the POS', async () => {
    expect(summary).toMatchObject({ orders: 0, liveOrders: 0, customOrders: 0 });
    expect(await OrderModel.countDocuments()).toBe(0);
    expect(pos.holds.size).toBe(0);
    for (const v of await VariantModel.find({ posVariantId: { $ne: null } }).lean()) {
      const inPos = pos.variants.find((p) => p.id === v.posVariantId)!;
      expect([v.onHand, v.reserved]).toEqual([inPos.onHand, inPos.reserved]);
    }
  });
});
