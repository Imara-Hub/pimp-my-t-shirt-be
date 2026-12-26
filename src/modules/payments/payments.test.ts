import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { MOCK_SIGNATURE_HEADER, MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { OrderStatus, PaymentStatus } from '../../shared/orders.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as delivery from '../delivery/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import * as orders from '../orders/service.js';
import { StaffModel } from '../staff/model.js';
import { ReservationModel, StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { PaymentModel, WebhookEventModel, type PaymentRecord } from './model.js';
import * as payments from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const SECRET = 'test-only-mock-payment-secret-0123456789';
const app = createApp();
const meta = { ip: '203.0.113.30' };
const PHONE = '0712 345 678';
let storage: LocalStorage;
let gateway: MockPaymentProvider;
let actor: ReturnType<typeof actorOf>;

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
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  setSms(new ConsoleSms(false));
  gateway = new MockPaymentProvider(SECRET);
  setPayments(gateway);
  actor = actorOf(await insertStaff('MANAGER'));
});
afterEach(() => vi.restoreAllMocks());

// --- helpers ----------------------------------------------------------------------------------

async function onlineOrder(onHand = 10, quantity = 1, extra: Record<string, unknown> = {}) {
  const { m } = await stockedProduct(actor, { onHand, price: 25_000 });
  const z = await delivery.createZone(actor, {
    name: { sw: 'Dar', en: 'Dar' },
    fee: 5_000,
    estimatedDays: { min: 1, max: 2 },
  });
  const placed = await placeFor(m, quantity, z._id, extra);
  return { ...placed, variant: m, zoneId: z._id };
}

async function placeFor(
  v: VariantRecord,
  quantity: number,
  zoneId: Types.ObjectId,
  extra: Record<string, unknown> = {},
) {
  const { token } = await cart.createCart(meta);
  await cart.addCartItem(token, { variantId: v._id.toHexString(), quantity }, meta);
  await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: zoneId.toHexString() }, meta);
  const { total } = await cart.quoteCart(token);
  return orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: 'ONLINE',
      customer: { name: 'Asha Juma', phone: PHONE },
      address: { area: 'Sinza, Kinondoni' },
      expectedTotal: total,
      ...extra,
    },
    meta,
  );
}

const reload = async (id: Types.ObjectId) => (await OrderModel.findById(id).lean<OrderRecord>())!;
const attempts = (orderId: Types.ObjectId) =>
  PaymentModel.find({ orderId }).sort({ createdAt: 1 }).lean<PaymentRecord[]>();
const latest = async (orderId: Types.ObjectId) => (await attempts(orderId)).at(-1)!;
const variantNow = async (id: Types.ObjectId) =>
  (await VariantModel.findById(id).lean<VariantRecord>())!;

/** The buyer answers the prompt; returns the signed webhook the gateway would send. */
async function answer(
  orderId: Types.ObjectId,
  outcome: 'SUCCEEDED' | 'FAILED',
  overrides: Parameters<MockPaymentProvider['simulate']>[2] = {},
) {
  const p = await latest(orderId);
  return gateway.simulate(p.providerReference!, outcome, overrides);
}

interface WebhookReply {
  status: number;
  body: { received?: boolean; duplicate?: boolean; outcome?: string; error?: string };
}

async function postWebhook(
  hook: { body: string; signature: string },
  path = '/webhooks/payments/mock',
): Promise<WebhookReply> {
  const res = await request(app)
    .post(path)
    .set('Content-Type', 'application/json')
    .set(MOCK_SIGNATURE_HEADER, hook.signature)
    .send(hook.body);
  return { status: res.status, body: res.body as WebhookReply['body'] };
}

/** Lets the hold run out and the expiry job release it (the order becomes EXPIRED). */
async function expire(order: OrderRecord) {
  await ReservationModel.updateOne(
    { _id: order.reservationId },
    { $set: { expiresAt: new Date(Date.now() - 1000) } },
  );
  await stock.releaseExpiredHolds();
  expect((await reload(order._id)).status).toBe(OrderStatus.EXPIRED);
}

// --- starting the payment ---------------------------------------------------------------------

describe('placeOrder starts the payment', () => {
  it('sends the prompt for the order total to the buyer phone', async () => {
    const { order, paymentStarted } = await onlineOrder();
    expect(paymentStarted).toBe(true);
    expect(order.paymentStatus).toBe(PaymentStatus.PENDING);
    const [p] = await attempts(order._id);
    expect(p).toMatchObject({
      status: 'PENDING',
      amount: 30_000,
      currency: 'TZS',
      phone: '+255712345678',
      provider: 'mock',
    });
    expect(p!.providerReference).toMatch(/^MOCK-/);
    const tx = await gateway.verify(p!.providerReference!);
    expect(tx).toMatchObject({ reference: p!._id.toHexString(), amount: 30_000, currency: 'TZS' });
  });

  it('pays from another mobile-money number when given one', async () => {
    const { order } = await onlineOrder(10, 1, { paymentPhone: '0754 000 111' });
    expect((await latest(order._id)).phone).toBe('+255754000111');
    expect(order.customer.phone).toBe('+255712345678');
  });

  it('refuses a paying number that is not a Tanzanian mobile', async () => {
    await expect(onlineOrder(10, 1, { paymentPhone: '12345' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('a gateway that refuses the prompt leaves the order unpaid and retryable', async () => {
    vi.spyOn(gateway, 'initiate').mockRejectedValueOnce(new Error('gateway down'));
    const { order, paymentStarted, created } = await onlineOrder();
    expect([created, paymentStarted]).toEqual([true, false]);
    expect(order.paymentStatus).toBe(PaymentStatus.UNPAID);
    expect((await latest(order._id)).status).toBe('FAILED');
    expect(payments.canRetryPayment(order)).toBe(true);
  });

  it('pay-on-delivery orders get no prompt', async () => {
    const { order } = await onlineOrder(10, 1, { paymentMethod: 'PAY_ON_DELIVERY' });
    expect(await attempts(order._id)).toHaveLength(0);
    await expect(payments.startPayment(order)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

// --- webhooks: the "done when" cases --------------------------------------------------------

describe('webhooks', () => {
  it('a valid payment: PAID, order CONFIRMED, reservation CONFIRMED', async () => {
    const { order } = await onlineOrder();
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, outcome: 'SUCCEEDED' });
    const after = await reload(order._id);
    expect(after).toMatchObject({
      status: OrderStatus.CONFIRMED,
      paymentStatus: PaymentStatus.PAID,
      amountPaid: 30_000,
    });
    expect(after.paidAt).toBeInstanceOf(Date);
    expect(after.statusHistory.at(-1)).toMatchObject({
      from: 'PENDING',
      to: 'CONFIRMED',
      by: 'SYSTEM',
    });
    const reservation = await ReservationModel.findById(order.reservationId).lean();
    expect(reservation).toMatchObject({ status: 'CONFIRMED', expiresAt: null });
    expect((await latest(order._id)).status).toBe('SUCCEEDED');
  });

  it('a duplicate webhook (same event id) is answered and ignored', async () => {
    const { order } = await onlineOrder();
    const hook = await answer(order._id, 'SUCCEEDED');
    expect((await postWebhook(hook)).body.outcome).toBe('SUCCEEDED');
    const again = await postWebhook(hook);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ received: true, duplicate: true });
    expect(await WebhookEventModel.countDocuments()).toBe(1);
    expect((await reload(order._id)).amountPaid).toBe(30_000);
  });

  it('the same payment reported by two events at once is applied once', async () => {
    const { order } = await onlineOrder();
    const first = await answer(order._id, 'SUCCEEDED');
    const second = await answer(order._id, 'SUCCEEDED');
    const results = await Promise.all([postWebhook(first), postWebhook(second)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(results.map((r) => r.body.outcome).sort()).toEqual(['ALREADY_SETTLED', 'SUCCEEDED']);
    const after = await reload(order._id);
    expect([after.paymentStatus, after.amountPaid]).toEqual([PaymentStatus.PAID, 30_000]);
    expect(after.statusHistory.filter((h) => h.to === 'CONFIRMED')).toHaveLength(1);
  });

  it('a bad signature is refused with 401 and changes nothing', async () => {
    const { order } = await onlineOrder();
    const hook = await answer(order._id, 'SUCCEEDED');
    const res = await postWebhook({ body: hook.body, signature: 'ab'.repeat(32) });
    expect(res.status).toBe(401);
    expect(await WebhookEventModel.countDocuments()).toBe(0);
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.PENDING);
  });

  it('a body changed after signing is refused (the signature covers the raw bytes)', async () => {
    const { order } = await onlineOrder();
    const hook = await answer(order._id, 'SUCCEEDED');
    const res = await postWebhook({
      body: hook.body.replace('{', '{ '),
      signature: hook.signature,
    });
    expect(res.status).toBe(401);
  });

  it('a missing signature, a malformed body and an unknown gateway are refused', async () => {
    expect((await request(app).post('/webhooks/payments/mock').send('{}')).status).toBe(401);
    const body = JSON.stringify({ hello: 'world' });
    expect((await postWebhook({ body, signature: gateway.sign(body) })).status).toBe(400);
    const notJson = 'not json';
    expect((await postWebhook({ body: notJson, signature: gateway.sign(notJson) })).status).toBe(
      400,
    );
    expect(
      (await postWebhook({ body, signature: gateway.sign(body) }, '/webhooks/payments/other'))
        .status,
    ).toBe(404);
  });

  it('the webhook body is never trusted: the gateway is asked', async () => {
    const { order } = await onlineOrder();
    const p = await latest(order._id);
    // A correctly signed event says "succeeded", but the gateway still has the payment pending.
    const body = JSON.stringify({
      eventId: 'evt_1',
      providerReference: p.providerReference,
      status: 'SUCCEEDED',
    });
    const res = await postWebhook({ body, signature: gateway.sign(body) });
    expect(res.body.outcome).toBe('STILL_PENDING');
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.PENDING);
  });

  it('a wrong amount is not accepted: MISMATCH, refund flagged, order unpaid', async () => {
    const { order } = await onlineOrder();
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED', { amount: 100 }));
    expect(res.body.outcome).toBe('MISMATCH');
    const after = await reload(order._id);
    expect([after.status, after.paymentStatus]).toEqual([
      OrderStatus.PENDING,
      PaymentStatus.UNPAID,
    ]);
    expect(await latest(order._id)).toMatchObject({
      status: 'MISMATCH',
      note: 'MISMATCH_AMOUNT',
      refundDue: true,
      reported: { amount: 100, currency: 'TZS' },
    });
    expect((await payments.paymentIssues()).edges).toHaveLength(1);
  });

  it('a wrong currency is not accepted', async () => {
    const { order } = await onlineOrder();
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED', { currency: 'KES' }));
    expect(res.body.outcome).toBe('MISMATCH');
    expect((await latest(order._id)).note).toBe('MISMATCH_CURRENCY');
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.UNPAID);
  });

  it('a wrong reference is not accepted', async () => {
    const { order } = await onlineOrder();
    const res = await postWebhook(
      await answer(order._id, 'SUCCEEDED', { reference: 'someone-else' }),
    );
    expect(res.body.outcome).toBe('MISMATCH');
    expect((await latest(order._id)).note).toBe('MISMATCH_REFERENCE');
  });

  it('a failed payment: UNPAID again, the buyer can retry while held', async () => {
    const { order } = await onlineOrder();
    const res = await postWebhook(await answer(order._id, 'FAILED'));
    expect(res.body.outcome).toBe('FAILED');
    const after = await reload(order._id);
    expect([after.status, after.paymentStatus]).toEqual([
      OrderStatus.PENDING,
      PaymentStatus.UNPAID,
    ]);
    expect(payments.canRetryPayment(after)).toBe(true);
    const retried = await payments.retryOrderPayment(
      { publicCode: order.publicCode, phone: PHONE },
      meta,
    );
    expect(retried.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(await attempts(order._id)).toHaveLength(2);
    await postWebhook(await answer(order._id, 'SUCCEEDED'));
    expect((await reload(order._id)).status).toBe(OrderStatus.CONFIRMED);
  });

  it('events in the wrong order: a late failure after a success changes nothing', async () => {
    const { order } = await onlineOrder();
    const p = await latest(order._id);
    await postWebhook(await answer(order._id, 'SUCCEEDED'));
    // An older "failed" event for the same payment arrives afterwards; the gateway says SUCCEEDED.
    const body = JSON.stringify({
      eventId: 'evt_old',
      providerReference: p.providerReference,
      status: 'FAILED',
    });
    const res = await postWebhook({ body, signature: gateway.sign(body) });
    expect(res.body.outcome).toBe('ALREADY_SETTLED');
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.PAID);
  });

  it('a webhook that arrives before the gateway id was stored still finds the payment', async () => {
    const { order } = await onlineOrder();
    const p = await latest(order._id);
    await PaymentModel.updateOne({ _id: p._id }, { $set: { providerReference: null } });
    const hook = await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    expect((await postWebhook(hook)).body.outcome).toBe('SUCCEEDED');
    expect((await latest(order._id)).providerReference).toBe(p.providerReference);
  });

  it('a handling that fails answers 500 and is handled again when the gateway resends', async () => {
    const { order } = await onlineOrder();
    const hook = await answer(order._id, 'SUCCEEDED');
    vi.spyOn(gateway, 'verify').mockRejectedValueOnce(new Error('gateway timeout'));
    expect((await postWebhook(hook)).status).toBe(500);
    expect((await postWebhook(hook)).body.outcome).toBe('SUCCEEDED');
  });
});

// --- late payments ----------------------------------------------------------------------------

describe('late payment (after the hold ran out)', () => {
  it('stock still there: reserved again, EXPIRED -> CONFIRMED, PAID', async () => {
    const { order, variant } = await onlineOrder(5, 2);
    await expire(order);
    expect((await variantNow(variant._id)).reserved).toBe(0);
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED'));
    expect(res.body.outcome).toBe('SUCCEEDED_LATE');
    const after = await reload(order._id);
    expect([after.status, after.paymentStatus]).toEqual([
      OrderStatus.CONFIRMED,
      PaymentStatus.PAID,
    ]);
    expect(after.reservationId.equals(order.reservationId)).toBe(false);
    const reservation = await ReservationModel.findById(after.reservationId).lean();
    expect(reservation).toMatchObject({ status: 'CONFIRMED' });
    expect((await variantNow(variant._id)).reserved).toBe(2);
    expect(after.statusHistory.map((h) => h.to)).toEqual(['PENDING', 'EXPIRED', 'CONFIRMED']);
  });

  it('stock gone: REFUND_DUE, staff alerted, the order stays EXPIRED and nothing is reserved', async () => {
    const { order, variant, zoneId } = await onlineOrder(1, 1);
    await expire(order);
    // Someone else buys the last shirt meanwhile.
    const other = await placeFor(variant, 1, zoneId);
    expect(other.created).toBe(true);
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED'));
    expect(res.body.outcome).toBe('REFUND_DUE');
    const after = await reload(order._id);
    expect(after).toMatchObject({
      status: OrderStatus.EXPIRED,
      paymentStatus: PaymentStatus.REFUND_DUE,
      amountPaid: 30_000,
    });
    expect(after.refundDueAt).toBeInstanceOf(Date);
    expect(await latest(order._id)).toMatchObject({
      status: 'SUCCEEDED',
      refundDue: true,
      note: 'EXPIRED_NO_STOCK',
    });
    expect((await variantNow(variant._id)).reserved).toBe(1);
    expect((await payments.refundDueOrders()).edges.map((e) => e.node.number)).toEqual([
      order.number,
    ]);
  });

  it('a success reported after a failure, once the stock is gone: REFUND_DUE, not an error', async () => {
    const { order, variant, zoneId } = await onlineOrder(1, 1);
    expect((await postWebhook(await answer(order._id, 'FAILED'))).body.outcome).toBe('FAILED');
    await expire(order);
    await placeFor(variant, 1, zoneId); // the last shirt is sold meanwhile
    // The gateway now says the same transaction was paid after all.
    const res = await postWebhook(await answer(order._id, 'SUCCEEDED'));
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('REFUND_DUE');
    expect(await reload(order._id)).toMatchObject({
      status: OrderStatus.EXPIRED,
      paymentStatus: PaymentStatus.REFUND_DUE,
      amountPaid: 30_000,
    });
  });

  it('a late failure after expiry just leaves the order expired and unpaid', async () => {
    const { order } = await onlineOrder();
    await expire(order);
    expect((await postWebhook(await answer(order._id, 'FAILED'))).body.outcome).toBe('FAILED');
    expect(await reload(order._id)).toMatchObject({ status: 'EXPIRED', paymentStatus: 'UNPAID' });
  });

  it('the buyer cannot start a payment after the hold ran out', async () => {
    const { order } = await onlineOrder();
    await postWebhook(await answer(order._id, 'FAILED'));
    await expire(order);
    await expect(
      payments.retryOrderPayment({ publicCode: order.publicCode, phone: PHONE }, meta),
    ).rejects.toMatchObject({ code: 'ORDER_EXPIRED' });
  });
});

// --- retries and double payments --------------------------------------------------------------

describe('retryOrderPayment', () => {
  it('refuses while a prompt is waiting, for a paid order and with the wrong phone', async () => {
    const { order } = await onlineOrder();
    const args = { publicCode: order.publicCode, phone: PHONE };
    await expect(payments.retryOrderPayment(args, meta)).rejects.toMatchObject({
      code: 'PAYMENT_IN_PROGRESS',
    });
    await expect(
      payments.retryOrderPayment({ ...args, phone: '0700000000' }, meta),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await postWebhook(await answer(order._id, 'SUCCEEDED'));
    await expect(payments.retryOrderPayment(args, meta)).rejects.toMatchObject({
      code: 'ALREADY_PAID',
    });
  });

  it('two retries at once start one prompt', async () => {
    const { order } = await onlineOrder();
    await postWebhook(await answer(order._id, 'FAILED'));
    const args = { publicCode: order.publicCode, phone: PHONE };
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => payments.retryOrderPayment(args, meta)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results)
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'PAYMENT_IN_PROGRESS' });
    expect((await attempts(order._id)).filter((p) => p.status === 'PENDING')).toHaveLength(1);
  });

  it('an unanswered prompt can be replaced after the timeout; paying both flags a refund', async () => {
    const { order } = await onlineOrder();
    const first = await latest(order._id);
    await PaymentModel.collection.updateOne(
      { _id: first._id },
      { $set: { createdAt: new Date(Date.now() - 5 * 60_000) } },
    );
    await payments.retryOrderPayment(
      { publicCode: order.publicCode, phone: PHONE, paymentPhone: '0754000111' },
      meta,
    );
    const all = await attempts(order._id);
    expect(all.map((p) => [p.status, p.note])).toEqual([
      ['FAILED', 'SUPERSEDED'],
      ['PENDING', null],
    ]);
    expect(all[1]!.phone).toBe('+255754000111');
    // The buyer pays the new prompt, then the old one too (a real gateway may still accept it).
    await postWebhook(await gateway.simulate(all[1]!.providerReference!, 'SUCCEEDED'));
    const late = await postWebhook(await gateway.simulate(all[0]!.providerReference!, 'SUCCEEDED'));
    expect(late.body.outcome).toBe('REFUND_DUE');
    const after = await reload(order._id);
    expect([after.paymentStatus, after.amountPaid]).toEqual([PaymentStatus.PAID, 30_000]);
    expect(await PaymentModel.findById(first._id).lean()).toMatchObject({
      refundDue: true,
      note: 'ALREADY_PAID',
    });
  });

  /** The first prompt goes unanswered and is replaced; returns [old, new] attempts. */
  async function supersededPrompt(order: OrderRecord) {
    const first = await latest(order._id);
    await PaymentModel.collection.updateOne(
      { _id: first._id },
      { $set: { createdAt: new Date(Date.now() - 5 * 60_000) } },
    );
    await payments.retryOrderPayment({ publicCode: order.publicCode, phone: PHONE }, meta);
    return attempts(order._id);
  }

  it('a late old prompt on a part-paid order (deposit) is refunded alone; the order goes on (review fix)', async () => {
    const { order } = await onlineOrder();
    // A deposit order (custom orders): the next prompt asks for 15 000 of the 30 000.
    await OrderModel.collection.updateOne({ _id: order._id }, { $set: { onlineAmount: 15_000 } });
    const [old, deposit] = await supersededPrompt(order);
    expect(deposit!.amount).toBe(15_000);
    await postWebhook(await gateway.simulate(deposit!.providerReference!, 'SUCCEEDED'));
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.PARTIALLY_PAID);

    const late = await postWebhook(await gateway.simulate(old!.providerReference!, 'SUCCEEDED'));
    expect(late.body.outcome).toBe('REFUND_DUE');
    const after = await reload(order._id);
    expect([after.status, after.paymentStatus, after.amountPaid]).toEqual([
      OrderStatus.CONFIRMED,
      PaymentStatus.PARTIALLY_PAID,
      15_000,
    ]);
    expect(await PaymentModel.findById(old!._id).lean()).toMatchObject({
      refundDue: true,
      note: 'ALREADY_PAID',
    });
  });

  it('a late old prompt after the order was refunded is flagged, not an error (review fix)', async () => {
    const { order } = await onlineOrder();
    const [old, current] = await supersededPrompt(order);
    await postWebhook(await gateway.simulate(current!.providerReference!, 'SUCCEEDED'));
    await processing.cancelOrder(actor, order._id, 'Buyer changed their mind');
    await payments.recordOrderRefund(actor, order._id, {
      amount: 30_000,
      method: 'MOBILE_MONEY',
      reference: 'RF-123',
    });
    expect((await reload(order._id)).paymentStatus).toBe(PaymentStatus.REFUNDED);

    const late = await postWebhook(await gateway.simulate(old!.providerReference!, 'SUCCEEDED'));
    expect(late.status).toBe(200);
    expect(late.body.outcome).toBe('REFUND_DUE');
    const after = await reload(order._id);
    expect([after.paymentStatus, after.amountPaid]).toEqual([PaymentStatus.REFUNDED, 30_000]);
    expect(await PaymentModel.findById(old!._id).lean()).toMatchObject({
      refundDue: true,
      note: 'ORDER_REFUNDED',
    });
    // Refunded on its own, like money paid twice.
    const refunded = await payments.recordPaymentRefund(actor, old!._id, {
      method: 'MOBILE_MONEY',
      reference: 'RF-124',
    });
    expect(refunded.refundDue).toBe(false);
  });

  it('is rate-limited per IP', async () => {
    const { order } = await onlineOrder();
    const args = { publicCode: order.publicCode, phone: PHONE };
    const ip = { ip: '198.51.100.9' };
    for (let i = 0; i < 60; i++) await payments.retryOrderPayment(args, ip).catch(() => undefined);
    await expect(payments.retryOrderPayment(args, ip)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });
});

// --- the missed-webhook job -------------------------------------------------------------------

describe('checkPendingPayments', () => {
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  it('settles a payment whose webhook never came', async () => {
    const { order } = await onlineOrder();
    await answer(order._id, 'SUCCEEDED'); // the gateway knows; no webhook is posted
    expect(await payments.checkPendingPayments(new Date())).toEqual({ checked: 0, settled: 0 });
    expect(await payments.checkPendingPayments(later(2))).toEqual({ checked: 1, settled: 1 });
    expect(await reload(order._id)).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PAID' });
  });

  it('leaves a still-pending payment, then gives up after a day', async () => {
    const { order } = await onlineOrder();
    expect(await payments.checkPendingPayments(later(2))).toEqual({ checked: 1, settled: 0 });
    expect((await latest(order._id)).status).toBe('PENDING');
    expect(await payments.checkPendingPayments(later(25 * 60))).toEqual({ checked: 1, settled: 1 });
    expect(await latest(order._id)).toMatchObject({ status: 'FAILED', note: 'NO_ANSWER' });
  });

  it('gives up an attempt the gateway never acknowledged (crash before the prompt)', async () => {
    const { order } = await onlineOrder();
    await PaymentModel.updateOne({ orderId: order._id }, { $set: { providerReference: null } });
    await payments.checkPendingPayments(later(2));
    expect(await latest(order._id)).toMatchObject({ status: 'FAILED', note: 'NOT_STARTED' });
    expect((await reload(order._id)).paymentStatus).toBe('UNPAID');
  });

  it('two servers running it at once check each payment once', async () => {
    for (let i = 0; i < 3; i++) await onlineOrder();
    const verify = vi.spyOn(gateway, 'verify');
    const runs = await Promise.all([1, 2, 3].map(() => payments.checkPendingPayments(later(2))));
    expect(runs.reduce((n, r) => n + r.checked, 0)).toBe(3);
    expect(verify).toHaveBeenCalledTimes(3);
  });
});

// --- state machines and GraphQL ---------------------------------------------------------------

describe('payment status', () => {
  it('only changes listed in the table are allowed', async () => {
    const { order } = await onlineOrder();
    await postWebhook(await answer(order._id, 'SUCCEEDED'));
    await expect(
      orders.movePaymentStatus(order._id, PaymentStatus.UNPAID, null as never),
    ).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });
  });

  it('the browser can never mark an order paid (no such operation)', async () => {
    const res = await gql(app, 'mutation { markOrderPaid(publicCode: "X") { status } }');
    expect(res.body.errors?.[0]?.message).toMatch(/markOrderPaid/);
  });
});

describe('GraphQL', () => {
  const RETRY = `mutation R($input: RetryOrderPaymentInput!) {
    retryOrderPayment(input: $input) { status paymentStatus canRetryPayment }
  }`;

  it('placeOrder reports paymentStarted; tracking shows canRetryPayment', async () => {
    const { order } = await onlineOrder();
    const res = await gql<{ trackOrder: { paymentStatus: string; canRetryPayment: boolean } }>(
      app,
      'query T($c: String!, $p: String!) { trackOrder(publicCode: $c, phone: $p) { paymentStatus canRetryPayment } }',
      { c: order.publicCode, p: PHONE },
    );
    expect(res.body.data?.trackOrder).toEqual({ paymentStatus: 'PENDING', canRetryPayment: false });
  });

  it('retryOrderPayment works for the buyer', async () => {
    const { order } = await onlineOrder();
    await postWebhook(await answer(order._id, 'FAILED'));
    const res = await gql(app, RETRY, { input: { publicCode: order.publicCode, phone: PHONE } });
    expect(res.body.data?.retryOrderPayment).toEqual({
      status: 'PENDING',
      paymentStatus: 'PENDING',
      canRetryPayment: false,
    });
  });

  it('staff see payments on the order; issues lists are MANAGER and OWNER only', async () => {
    const { order } = await onlineOrder();
    await postWebhook(await answer(order._id, 'SUCCEEDED', { amount: 1 }));
    const manager = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const staff = (await loginAs(app, (await insertStaff('ORDER_STAFF')).email)).accessToken;
    const q = `query O($id: ID!) { order(id: $id) { paymentStatus payments { status amount note reportedAmount refundDue } } }`;
    const res = await gql<{ order: { payments: unknown[] } }>(
      app,
      q,
      { id: order._id.toHexString() },
      { token: staff },
    );
    expect(res.body.data?.order.payments).toEqual([
      {
        status: 'MISMATCH',
        amount: 30_000,
        note: 'MISMATCH_AMOUNT',
        reportedAmount: 1,
        refundDue: true,
      },
    ]);
    const issues =
      '{ paymentIssues { edges { node { status } } } refundDueOrders { edges { node { number } } } }';
    expect(errorCode(await gql(app, issues, {}, { token: staff }))).toBe('FORBIDDEN');
    const ok = await gql<{ paymentIssues: { edges: unknown[] } }>(
      app,
      issues,
      {},
      { token: manager },
    );
    expect(ok.body.data?.paymentIssues.edges).toHaveLength(1);
  });
});
