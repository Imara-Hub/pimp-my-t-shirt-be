import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import { ConsoleEmail, NoEmail, setEmail } from '../../providers/email/index.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { MAX_SEND_ATTEMPTS } from '../../shared/notifications.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as delivery from '../delivery/service.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import * as orders from '../orders/service.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { OutboxModel } from './model.js';
import * as notifications from './service.js';
import { renderBuyer, renderStaff } from './templates.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.50' };
const PHONE = '+255712345678';
let storage: LocalStorage;
let sms: ConsoleSms;
let email: ConsoleEmail;
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;
let clerk: ReturnType<typeof actorOf>;
let variant: VariantRecord;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  setSms(undefined);
  setEmail(undefined);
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
  ]) {
    await VariantModel.db.collection(name).deleteMany({});
  }
  await StockMovementModel.collection.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await StaffModel.deleteMany({});
  await resetRateLimits();
  sms = new ConsoleSms(false);
  setSms(sms);
  email = new ConsoleEmail(false);
  setEmail(email);
  gateway = new MockPaymentProvider('test-only-mock-payment-secret-0123456789');
  setPayments(gateway);
  manager = actorOf(await insertStaff('MANAGER'));
  clerk = actorOf(await insertStaff('ORDER_STAFF'));
});
afterEach(() => vi.restoreAllMocks());

// --- helpers ----------------------------------------------------------------------------------

async function place(
  method: 'ONLINE' | 'PAY_ON_DELIVERY',
  extra: Record<string, unknown> = {},
  onHand = 10,
) {
  ({ m: variant } = await stockedProduct(manager, { onHand, price: 25_000 }));
  const z = await delivery.createZone(manager, {
    name: { sw: 'Dar', en: 'Dar' },
    fee: 5_000,
    estimatedDays: { min: 1, max: 2 },
  });
  const { token } = await cart.createCart(meta);
  await cart.addCartItem(token, { variantId: variant._id.toHexString(), quantity: 1 }, meta);
  await cart.setCartDelivery(token, { method: 'DELIVERY', zoneId: z._id.toHexString() }, meta);
  const { total } = await cart.quoteCart(token);
  const { order } = await orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: method,
      customer: { name: 'Asha', phone: '0712345678', email: 'asha@example.com' },
      address: { area: 'Sinza' },
      expectedTotal: total,
      ...extra,
    },
    meta,
  );
  return order;
}

async function confirmedPod(extra: Record<string, unknown> = {}) {
  const order = await place('PAY_ON_DELIVERY', extra);
  const code = /\b(\d{6})\b/.exec(sms.inbox(PHONE)[0]!.text)![1]!;
  return orders.confirmOrderPhone(order.publicCode, code, meta);
}

const outbox = (filter: Record<string, unknown> = {}) =>
  OutboxModel.find(filter).sort({ _id: 1 }).lean();
const templatesFor = async (o: { _id: Types.ObjectId }) =>
  (await outbox({ entityId: o._id.toHexString() })).map((m) => `${m.template}:${m.channel}`);

// --- queueing with the event ------------------------------------------------------------------

describe('messages are queued with their event', () => {
  it('pay on delivery confirmed: buyer SMS + email, staff alert for each order handler', async () => {
    const o = await confirmedPod();
    expect(await templatesFor(o)).toEqual([
      'ORDER_CONFIRMED:SMS',
      'ORDER_CONFIRMED:EMAIL',
      'NEW_ORDER:EMAIL',
      'NEW_ORDER:EMAIL',
    ]);
    const [smsMsg] = await outbox({ template: 'ORDER_CONFIRMED', channel: 'SMS' });
    expect(smsMsg).toMatchObject({ to: PHONE, status: 'PENDING', attempts: 0 });
    expect(smsMsg!.text).toContain('imethibitishwa'); // Swahili by default
    const staffTo = (await outbox({ template: 'NEW_ORDER' })).map((m) => m.to).sort();
    const staffEmails = (
      await StaffModel.find({ role: { $in: ['MANAGER', 'ORDER_STAFF'] } }).lean()
    )
      .map((s) => s.email)
      .sort();
    expect(staffTo).toEqual(staffEmails);
  });

  it('English buyers get English; no email without an address', async () => {
    const o = await confirmedPod({
      language: 'en',
      customer: { name: 'Asha', phone: '0712345678' },
    });
    const msgs = await outbox({ entityId: o._id.toHexString(), template: 'ORDER_CONFIRMED' });
    expect(msgs.map((m) => m.channel)).toEqual(['SMS']);
    expect(msgs[0]!.text).toContain('is confirmed');
  });

  it('paid online: a payment receipt (says confirmed) and the staff alert', async () => {
    const o = await place('ONLINE');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    expect(await templatesFor(o)).toEqual([
      'PAYMENT_RECEIVED:SMS',
      'PAYMENT_RECEIVED:EMAIL',
      'NEW_ORDER:EMAIL',
      'NEW_ORDER:EMAIL',
    ]);
  });

  it('processing: shipped (again after a failed delivery), cash received, cancelled, refunded', async () => {
    const o = await confirmedPod();
    const move = (status: string, extra = {}) =>
      processing.updateOrderStatus(clerk, o._id, { status, ...extra });
    await move('PACKED');
    await move('SHIPPED', { courier: { name: 'Juma', trackingReference: 'J-1' } });
    await move('DELIVERY_FAILED');
    await move('SHIPPED');
    const shipped = await outbox({ template: 'SHIPPED', channel: 'SMS' });
    expect(shipped).toHaveLength(2);
    expect(shipped[0]!.text).toContain('Juma');
    await payments.recordOrderPayment(clerk, o._id, { amount: 30_000, method: 'CASH' });
    expect(await outbox({ template: 'PAYMENT_RECEIVED' })).toHaveLength(2); // SMS + email
  });

  it('cancel a paid order: buyer told, staff alerted to refund; full refund: buyer told', async () => {
    const o = await place('ONLINE');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    await processing.cancelOrder(manager, o._id, 'Out of ink');
    expect((await outbox({ template: 'CANCELLED' })).map((m) => m.channel)).toEqual([
      'SMS',
      'EMAIL',
    ]);
    const alerts = await outbox({ template: 'REFUND_DUE' });
    expect(alerts.map((m) => m.to)).toEqual([
      (await StaffModel.findOne({ role: 'MANAGER' }).lean())!.email,
    ]);
    expect(alerts[0]!.text).toContain('30,000');
    const owner = actorOf(await insertStaff('OWNER'));
    await payments.recordOrderRefund(owner, o._id, {
      amount: 30_000,
      method: 'CASH',
      reference: 'R-1',
    });
    expect((await outbox({ template: 'REFUNDED', channel: 'SMS' }))[0]!.text).toContain('30,000');
  });

  it('a pickup order ready: buyer told where', async () => {
    const order = await place('PAY_ON_DELIVERY');
    await OrderModel.updateOne(
      { _id: order._id },
      {
        $set: {
          status: 'PACKED',
          'delivery.method': 'PICKUP',
          'delivery.pickupAddress': { sw: 'Kariakoo', en: 'Kariakoo' },
        },
      },
    );
    await processing.updateOrderStatus(clerk, order._id, { status: 'READY_FOR_PICKUP' });
    expect((await outbox({ template: 'READY_FOR_PICKUP', channel: 'SMS' }))[0]!.text).toContain(
      'Kariakoo',
    );
  });

  it('a failed event leaves nothing queued (same transaction)', async () => {
    const o = await place('PAY_ON_DELIVERY');
    vi.spyOn(OrderModel, 'findOneAndUpdate').mockImplementationOnce(() => {
      throw new Error('database down');
    });
    const code = /\b(\d{6})\b/.exec(sms.inbox(PHONE)[0]!.text)![1]!;
    await expect(orders.confirmOrderPhone(o.publicCode, code, meta)).rejects.toThrow();
    expect(await outbox()).toHaveLength(0);
  });
});

describe('the same event is never queued twice', () => {
  it('queued again: still one message', async () => {
    const o = await confirmedPod();
    const order = (await OrderModel.findById(o._id).lean<OrderRecord>())!;
    for (let i = 0; i < 3; i++) {
      await withTransaction((s) =>
        notifications.notifyBuyer(order, 'ORDER_CONFIRMED', 'confirmed', s),
      );
    }
    expect(await outbox({ template: 'ORDER_CONFIRMED' })).toHaveLength(2); // one SMS, one email
  });

  it('queued by 10 transactions at once: still one message', async () => {
    const o = await confirmedPod();
    const order = (await OrderModel.findById(o._id).lean<OrderRecord>())!;
    await OutboxModel.deleteMany({});
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withTransaction((s) => notifications.notifyBuyer(order, 'SHIPPED', '4', s)),
      ),
    );
    expect(await outbox()).toHaveLength(2);
  });

  it('a duplicate webhook does not send a second receipt', async () => {
    const o = await place('ONLINE');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await Promise.all([1, 2, 3].map(() => payments.settleFromGateway(p.providerReference!)));
    expect(await outbox({ template: 'PAYMENT_RECEIVED' })).toHaveLength(2);
  });
});

// --- low stock --------------------------------------------------------------------------------

describe('low stock alert', () => {
  it('when what is available drops to the threshold, once a day per variant', async () => {
    await confirmedPod(); // 10 on hand, 1 reserved: 9 available
    expect(await outbox({ template: 'LOW_STOCK' })).toHaveLength(0);
    const owner = actorOf(await insertStaff('OWNER'));
    await stock.writeOffStock(owner, {
      variantId: variant._id.toHexString(),
      quantity: 6,
      reason: 'DAMAGED',
    });
    const alerts = await outbox({ template: 'LOW_STOCK' });
    expect(alerts.map((a) => a.to).sort()).toEqual(
      (await StaffModel.find({ role: { $in: ['OWNER', 'MANAGER'] } }).lean())
        .map((s) => s.email)
        .sort(),
    );
    expect(alerts[0]!.text).toContain('3');
    await stock.writeOffStock(owner, {
      variantId: variant._id.toHexString(),
      quantity: 1,
      reason: 'DAMAGED',
    });
    await stock.receiveStock(owner, {
      variantId: variant._id.toHexString(),
      quantity: 5,
      reason: 'NEW_STOCK',
    });
    await stock.writeOffStock(owner, {
      variantId: variant._id.toHexString(),
      quantity: 5,
      reason: 'DAMAGED',
    });
    expect(await outbox({ template: 'LOW_STOCK' })).toHaveLength(alerts.length);
  });
});

// --- sending ----------------------------------------------------------------------------------

describe('sendDueNotifications', () => {
  it('sends SMS and emails, then marks them SENT', async () => {
    await confirmedPod();
    const before = sms.inbox(PHONE).length;
    const result = await notifications.sendDueNotifications();
    expect(result).toEqual({ sent: 4, failed: 0 });
    expect(sms.inbox(PHONE).length).toBe(before + 1);
    expect(sms.inbox(PHONE)[0]!.text).toContain('imethibitishwa');
    expect(email.inbox('asha@example.com')[0]!.subject).toMatch(/^Oda .* imethibitishwa$/);
    expect((await outbox()).every((m) => m.status === 'SENT' && m.sentAt)).toBe(true);
    expect(await notifications.sendDueNotifications()).toEqual({ sent: 0, failed: 0 });
  });

  it('gives each email its outbox id, so the provider can send a retry only once', async () => {
    await confirmedPod();
    const emailSpy = vi.spyOn(email, 'send');
    await notifications.sendDueNotifications();
    const emails = await outbox({ channel: 'EMAIL' });
    expect(emails.length).toBeGreaterThan(0);
    expect(emailSpy.mock.calls.map(([m]) => m.id).sort()).toEqual(
      emails.map((m) => m._id.toHexString()).sort(),
    );
  });

  it('with email off (EMAIL_DRIVER=none), emails wait untouched and go out once a provider is set', async () => {
    await confirmedPod();
    setEmail(new NoEmail());
    const first = await notifications.sendDueNotifications();
    expect(first.failed).toBe(0);
    const waiting = await outbox({ channel: 'EMAIL' });
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((m) => m.status === 'PENDING' && m.attempts === 0 && !m.lastError)).toBe(
      true,
    );
    expect((await outbox({ channel: 'SMS' })).every((m) => m.status === 'SENT')).toBe(true);

    setEmail(email);
    expect(await notifications.sendDueNotifications()).toEqual({ sent: waiting.length, failed: 0 });
    expect((await outbox({ channel: 'EMAIL' })).every((m) => m.status === 'SENT')).toBe(true);
  });

  it('a failed SMS is retried later and given up after the last try; the order is untouched', async () => {
    const o = await confirmedPod();
    vi.spyOn(sms, 'send').mockRejectedValue(new Error('SMS gateway down'));
    let now = new Date();
    const first = await notifications.sendDueNotifications(now);
    expect(first).toEqual({ sent: 3, failed: 1 });
    const [m] = await outbox({ channel: 'SMS' });
    expect(m).toMatchObject({ status: 'PENDING', attempts: 1, lastError: 'SMS gateway down' });
    expect(m!.nextAttemptAt.getTime()).toBeGreaterThan(now.getTime() + 59_000);
    expect(await notifications.sendDueNotifications(now)).toEqual({ sent: 0, failed: 0 });
    for (let i = 1; i < MAX_SEND_ATTEMPTS; i++) {
      now = new Date(now.getTime() + 4 * 3600_000);
      await notifications.sendDueNotifications(now);
    }
    expect((await outbox({ channel: 'SMS' }))[0]).toMatchObject({
      status: 'FAILED',
      attempts: MAX_SEND_ATTEMPTS,
    });
    expect((await OrderModel.findById(o._id).lean())!.status).toBe('CONFIRMED');

    vi.restoreAllMocks();
    const retried = await notifications.retryNotification(m!._id.toHexString());
    expect(retried).toMatchObject({ status: 'PENDING', attempts: 0 });
    expect(await notifications.sendDueNotifications()).toEqual({ sent: 1, failed: 0 });
  });

  it('two servers sending at once send each message once', async () => {
    await confirmedPod();
    const sendSpy = vi.spyOn(sms, 'send');
    const emailSpy = vi.spyOn(email, 'send');
    const runs = await Promise.all([1, 2, 3].map(() => notifications.sendDueNotifications()));
    expect(runs.reduce((n, r) => n + r.sent, 0)).toBe(4);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(emailSpy).toHaveBeenCalledTimes(3);
  });
});

// --- templates and GraphQL --------------------------------------------------------------------

describe('templates', () => {
  it('every buyer template exists in Swahili and English, money as whole TZS', () => {
    for (const t of [
      'ORDER_CONFIRMED',
      'PAYMENT_RECEIVED',
      'SHIPPED',
      'READY_FOR_PICKUP',
      'CANCELLED',
      'REFUNDED',
    ] as const) {
      for (const lang of ['sw', 'en'] as const) {
        const r = renderBuyer(t, lang, {
          shopName: 'Pimp',
          customerName: 'Asha',
          publicCode: 'ABCD2345',
          total: 1_250_000,
        });
        expect(r.subject).toContain('ABCD-2345');
        expect(r.text.length).toBeGreaterThan(10);
        expect(r.text.length).toBeLessThanOrEqual(160);
        if (t === 'ORDER_CONFIRMED') expect(r.text).toContain('TZS 1,250,000');
      }
    }
    for (const t of ['NEW_ORDER', 'REFUND_DUE', 'LOW_STOCK'] as const) {
      const r = renderStaff(t, {
        orderNumber: 'W-000001',
        total: 1,
        amount: 1,
        why: 'X',
        sku: 'S',
        available: 1,
      });
      expect(r.subject).toContain(' / ');
    }
  });
});

describe('GraphQL', () => {
  it('managers see the outbox (phones masked) and the order messages; ORDER_STAFF cannot list the outbox', async () => {
    const o = await confirmedPod();
    const boss = (await loginAs(app, (await insertStaff('MANAGER')).email)).accessToken;
    const staff = (await loginAs(app, (await insertStaff('ORDER_STAFF')).email)).accessToken;
    const q =
      '{ notificationOutbox(first: 10, status: PENDING) { edges { node { template channel to status } } } }';
    const res = await gql<{
      notificationOutbox: { edges: { node: { channel: string; to: string } }[] };
    }>(app, q, {}, { token: boss });
    const smsNode = res.body.data!.notificationOutbox.edges.find(
      (e) => e.node.channel === 'SMS',
    )!.node;
    expect(smsNode.to).not.toContain('712345');
    expect(errorCode(await gql(app, q, {}, { token: staff }))).toBe('FORBIDDEN');
    const order = await gql<{ order: { notifications: { template: string }[] } }>(
      app,
      'query O($id: ID!) { order(id: $id) { notifications { template } } }',
      { id: o._id.toHexString() },
      { token: staff },
    );
    expect(order.body.data?.order.notifications.map((n) => n.template)).toContain(
      'ORDER_CONFIRMED',
    );
  });
});
