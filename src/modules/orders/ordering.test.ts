import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { NoPayments, setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, NoSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as customOrders from '../custom-orders/service.js';
import * as delivery from '../delivery/service.js';
import { StaffModel } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import { OrderModel } from './model.js';
import { orderingStatus } from './ordering.js';
import * as orders from './service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.31' };
let storage: LocalStorage;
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
  setSms(new ConsoleSms(false));
  setPayments(undefined);
  actor = actorOf(await insertStaff('MANAGER'));
});

afterEach(() => {
  setSms(undefined);
  setPayments(undefined);
});

// --- helpers ----------------------------------------------------------------------------------

const smsOff = () => setSms(new NoSms());
const paymentsOff = () => setPayments(new NoPayments());

const zone = (extra: Record<string, unknown> = {}) =>
  delivery.createZone(actor, {
    name: { sw: 'Dar', en: 'Dar' },
    fee: 5_000,
    estimatedDays: { min: 1, max: 2 },
    ...extra,
  });

async function readyCart(v: VariantRecord, zoneId: Types.ObjectId) {
  const { token } = await cart.createCart(meta);
  await cart.addCartItem(token, { variantId: v._id.toHexString(), quantity: 2 }, meta);
  await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zoneId.toHexString() }, meta);
  return token;
}

const quoteOf = async (token: string) => {
  const q = await cart.quoteCart(token);
  return {
    methods: q.paymentMethods,
    issues: q.issues.map((i) => i.code),
    ready: q.readyForCheckout,
  };
};

// --- tests ------------------------------------------------------------------------------------

describe('ordering status comes from the gateways', () => {
  it('both gateways: orders open, both ways to pay', () => {
    expect(orderingStatus()).toEqual({
      ordersOpen: true,
      onlinePayment: true,
      payOnDelivery: true,
    });
  });

  it('no payment gateway: pay on delivery only', () => {
    paymentsOff();
    expect(orderingStatus()).toEqual({
      ordersOpen: true,
      onlinePayment: false,
      payOnDelivery: true,
    });
  });

  it('no SMS: online only (pay on delivery needs the code)', () => {
    smsOff();
    expect(orderingStatus()).toEqual({
      ordersOpen: true,
      onlinePayment: true,
      payOnDelivery: false,
    });
  });

  it('neither: orders closed', () => {
    smsOff();
    paymentsOff();
    expect(orderingStatus()).toEqual({
      ordersOpen: false,
      onlinePayment: false,
      payOnDelivery: false,
    });
  });

  it('is public in GraphQL', async () => {
    smsOff();
    paymentsOff();
    const res = await gql<{ ordering: unknown }>(
      app,
      '{ ordering { ordersOpen onlinePayment payOnDelivery } }',
    );
    expect(res.body.data!.ordering).toEqual({
      ordersOpen: false,
      onlinePayment: false,
      payOnDelivery: false,
    });
  });
});

describe('cart quote offers only ways to pay that exist', () => {
  it('without a payment gateway: pay on delivery only, ready to check out', async () => {
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    expect(await quoteOf(token)).toEqual({ methods: ['PAY_ON_DELIVERY'], issues: [], ready: true });
  });

  it('without SMS: online only', async () => {
    smsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    expect(await quoteOf(token)).toEqual({ methods: ['ONLINE'], issues: [], ready: true });
  });

  it('with neither: ORDERS_CLOSED and not ready', async () => {
    smsOff();
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    expect(await quoteOf(token)).toEqual({ methods: [], issues: ['ORDERS_CLOSED'], ready: false });
  });

  it('an empty cart gets no ORDERS_CLOSED issue', async () => {
    smsOff();
    paymentsOff();
    const { token } = await cart.createCart(meta);
    expect((await cart.quoteCart(token)).issues).toEqual([]);
  });

  it('no payment gateway and a zone without pay on delivery: NO_PAYMENT_METHOD', async () => {
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone({ payOnDelivery: false }))._id);
    expect(await quoteOf(token)).toEqual({
      methods: [],
      issues: ['NO_PAYMENT_METHOD'],
      ready: false,
    });
  });

  it('paying at pickup is not offered without SMS', async () => {
    smsOff();
    const res = await gql<{ deliveryOptions: { pickup: unknown } }>(
      app,
      '{ deliveryOptions { pickup { enabled payAtPickupAvailable } } }',
    );
    expect(res.body.data!.deliveryOptions.pickup).toEqual({
      enabled: true,
      payAtPickupAvailable: false,
    });
  });
});

describe('checkout while orders are closed', () => {
  it('placeOrder answers ORDERS_CLOSED and holds nothing', async () => {
    smsOff();
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    const input = {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: 'PAY_ON_DELIVERY',
      customer: { name: 'Asha Juma', phone: '0712 345 678' },
      address: { area: 'Sinza, Kinondoni', landmark: 'Near the market' },
      expectedTotal: 55_000,
    };
    await expect(orders.placeOrder(input, meta)).rejects.toMatchObject({ code: 'ORDERS_CLOSED' });
    expect(await OrderModel.countDocuments()).toBe(0);
    expect((await VariantModel.findById(m._id).lean())!.reserved).toBe(0);
  });

  it('pay on delivery still works without a payment gateway', async () => {
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    const placed = await orders.placeOrder(
      {
        cartToken: token,
        clientRequestId: randomUUID(),
        paymentMethod: 'PAY_ON_DELIVERY',
        customer: { name: 'Asha Juma', phone: '0712 345 678' },
        address: { area: 'Sinza, Kinondoni', landmark: 'Near the market' },
        expectedTotal: 55_000,
      },
      meta,
    );
    expect([placed.created, placed.codeSent]).toEqual([true, true]);
  });

  it('online payment is refused without a payment gateway', async () => {
    paymentsOff();
    const { m } = await stockedProduct(actor);
    const token = await readyCart(m, (await zone())._id);
    await expect(
      orders.placeOrder(
        {
          cartToken: token,
          clientRequestId: randomUUID(),
          paymentMethod: 'ONLINE',
          customer: { name: 'Asha Juma', phone: '0712 345 678' },
          address: { area: 'Sinza, Kinondoni', landmark: 'Near the market' },
          expectedTotal: 55_000,
        },
        meta,
      ),
    ).rejects.toMatchObject({ code: 'PAYMENT_METHOD_UNAVAILABLE' });
  });
});

describe('custom DTF orders are paid online only', () => {
  it('submitting and paying answer ORDERS_CLOSED without a payment gateway', async () => {
    paymentsOff();
    await expect(customOrders.submitCustomOrder({}, meta)).rejects.toMatchObject({
      code: 'ORDERS_CLOSED',
    });
    await expect(customOrders.payCustomOrder({}, meta)).rejects.toMatchObject({
      code: 'ORDERS_CLOSED',
    });
    const res = await gql(
      app,
      'mutation ($input: PayCustomOrderInput!) { payCustomOrder(input: $input) { publicCode } }',
      { input: { publicCode: 'ABCD-EFGH', phone: '0712345678' } },
    );
    expect(errorCode(res)).toBe('ORDERS_CLOSED');
  });
});

describe('payment webhooks without a gateway', () => {
  it('answer 404', async () => {
    paymentsOff();
    const res = await request(app)
      .post('/webhooks/payments/none')
      .set('content-type', 'application/json')
      .send('{}');
    expect(res.status).toBe(404);
  });
});
