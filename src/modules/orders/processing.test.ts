import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../http/app.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import {
  ORDER_TRANSITIONS,
  OrderStatus,
  PaymentStatus,
  STAFF_ORDER_STATUSES,
} from '../../shared/orders.js';
import { AuditEntryModel } from '../audit/model.js';
import * as cart from '../cart/service.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import * as delivery from '../delivery/service.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { ReservationModel, StockMovementModel } from '../stock/model.js';
import { OrderModel, type OrderRecord } from './model.js';
import * as processing from './processing.js';
import * as orders from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
const meta = { ip: '203.0.113.40' };
const PHONE = '0712 345 678';
let storage: LocalStorage;
let sms: ConsoleSms;
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;
let owner: ReturnType<typeof actorOf>;
let clerk: ReturnType<typeof actorOf>;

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
  sms = new ConsoleSms(false);
  setSms(sms);
  gateway = new MockPaymentProvider('test-only-mock-payment-secret-0123456789');
  setPayments(gateway);
  manager = actorOf(await insertStaff('MANAGER'));
  owner = actorOf(await insertStaff('OWNER'));
  clerk = actorOf(await insertStaff('ORDER_STAFF'));
});
afterEach(() => vi.restoreAllMocks());

// --- helpers ----------------------------------------------------------------------------------

let variant: VariantRecord;

/** A placed order (2 shirts of 25 000 + 5 000 delivery = 55 000, or 50 000 for pickup). */
async function place(method: 'ONLINE' | 'PAY_ON_DELIVERY', pickup = false, onHand = 10) {
  ({ m: variant } = await stockedProduct(manager, { onHand, price: 25_000 }));
  const z = await delivery.createZone(manager, {
    name: { sw: 'Dar', en: 'Dar' },
    fee: 5_000,
    estimatedDays: { min: 1, max: 2 },
  });
  const { token } = await cart.createCart(meta);
  await cart.addCartItem(token, { variantId: variant._id.toHexString(), quantity: 2 }, meta);
  await cart.setCartDelivery(
    token,
    pickup ? { method: 'PICKUP' } : { method: 'DELIVERY', zoneId: z._id.toHexString() },
    meta,
  );
  const { total } = await cart.quoteCart(token);
  const { order } = await orders.placeOrder(
    {
      cartToken: token,
      clientRequestId: randomUUID(),
      paymentMethod: method,
      customer: { name: 'Asha Juma', phone: PHONE },
      address: pickup ? undefined : { area: 'Sinza, Kinondoni' },
      expectedTotal: total,
    },
    meta,
  );
  return order;
}

/** A pay-on-delivery order confirmed with its SMS code. */
async function confirmedPod(pickup = false) {
  const order = await place('PAY_ON_DELIVERY', pickup);
  const code = /\b(\d{6})\b/.exec(sms.inbox('+255712345678')[0]!.text)![1]!;
  return orders.confirmOrderPhone(order.publicCode, code, meta);
}

/** An online order paid through the mock gateway (CONFIRMED, PAID). */
async function paidOnline(pickup = false) {
  const order = await place('ONLINE', pickup);
  const p = (await PaymentModel.findOne({ orderId: order._id }).lean<PaymentRecord>())!;
  await gateway.simulate(p.providerReference!, 'SUCCEEDED');
  expect(await payments.settleFromGateway(p.providerReference!)).toBe('SUCCEEDED');
  return reload(order._id);
}

const reload = async (id: Types.ObjectId) => (await OrderModel.findById(id).lean<OrderRecord>())!;
const stockNow = async () => (await VariantModel.findById(variant._id).lean<VariantRecord>())!;
const move = (o: { _id: Types.ObjectId }, status: string, extra: Record<string, unknown> = {}) =>
  processing.updateOrderStatus(clerk, o._id, { status, ...extra });
const cash = (o: { _id: Types.ObjectId }, amount: number) =>
  payments.recordOrderPayment(clerk, o._id, { amount, method: 'CASH' });

// --- the "done when" ----------------------------------------------------------------------------

describe('every status change not in spec section 6 is rejected', () => {
  const ALL = Object.values(OrderStatus);

  it('staff status changes', async () => {
    const forDelivery = await paidOnline(false);
    const forPickup = await paidOnline(true);
    let checked = 0;
    for (const from of ALL) {
      for (const to of STAFF_ORDER_STATUSES) {
        if (ORDER_TRANSITIONS[from].includes(to)) continue;
        const pickupTarget = to === 'READY_FOR_PICKUP' || to === 'PICKED_UP';
        const o = pickupTarget ? forPickup : forDelivery;
        await OrderModel.updateOne({ _id: o._id }, { $set: { status: from } });
        await expect(move(o, to), `${from} -> ${to}`).rejects.toMatchObject({
          code: 'INVALID_STATUS_TRANSITION',
          extensions: { details: { from, to } },
        });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(60);
  });

  it('an unpaid order skipping a step is refused as a transition, not as unpaid', async () => {
    const o = await confirmedPod();
    await move(o, 'PACKED');
    await expect(move(o, 'DELIVERED')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
      extensions: { details: { from: 'PACKED', to: 'DELIVERED' } },
    });
  });

  it('cancel only from PENDING, CONFIRMED, PACKED and READY_FOR_PICKUP', async () => {
    const o = await paidOnline();
    for (const from of ALL.filter((s) => !ORDER_TRANSITIONS[s].includes('CANCELLED'))) {
      await OrderModel.updateOne({ _id: o._id }, { $set: { status: from } });
      await expect(processing.cancelOrder(manager, o._id, 'test'), from).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    }
  });

  it('staff cannot set CONFIRMED, EXPIRED, PENDING or CANCELLED by hand', async () => {
    const o = await paidOnline();
    for (const status of ['CONFIRMED', 'EXPIRED', 'PENDING', 'CANCELLED']) {
      await expect(move(o, status)).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    }
  });
});

// --- delivery flow ----------------------------------------------------------------------------

describe('pay on delivery, delivered', () => {
  it('packed, shipped (stock leaves the shelf), paid in cash at the door, delivered', async () => {
    const o = await confirmedPod();
    expect(await stockNow()).toMatchObject({ onHand: 10, reserved: 2 });
    await move(o, 'PACKED');
    const shipped = await move(o, 'SHIPPED', {
      courier: { name: 'Bodaboda Juma', trackingReference: 'BJ-77' },
    });
    expect(shipped.courier).toEqual({ name: 'Bodaboda Juma', trackingReference: 'BJ-77' });
    expect(shipped.shippedAt).toBeInstanceOf(Date);
    expect(await stockNow()).toMatchObject({ onHand: 8, reserved: 0 });
    expect((await ReservationModel.findById(o.reservationId).lean())!.status).toBe('COMMITTED');

    await expect(move(o, 'DELIVERED')).rejects.toMatchObject({
      code: 'NOT_FULLY_PAID',
      extensions: { details: { due: 55_000 } },
    });
    const part = await cash(o, 20_000);
    expect([part.paymentStatus, part.amountPaid]).toEqual(['PARTIALLY_PAID', 20_000]);
    await expect(cash(o, 40_000)).rejects.toMatchObject({
      code: 'AMOUNT_TOO_HIGH',
      extensions: { details: { due: 35_000 } },
    });
    await expect(
      payments.recordOrderPayment(clerk, o._id, { amount: 35_000, method: 'MOBILE_MONEY' }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    const paid = await payments.recordOrderPayment(clerk, o._id, {
      amount: 35_000,
      method: 'MOBILE_MONEY',
      reference: 'MP240101XYZ',
    });
    expect([paid.paymentStatus, paid.amountPaid, paid.collections.length]).toEqual([
      'PAID',
      55_000,
      2,
    ]);
    expect(paid.paidAt).toBeInstanceOf(Date);
    await expect(cash(o, 1)).rejects.toMatchObject({ code: 'ALREADY_PAID' });

    const done = await move(o, 'DELIVERED');
    expect(done.status).toBe('DELIVERED');
    expect(done.deliveredAt).toBeInstanceOf(Date);
    expect(done.statusHistory.map((h) => h.to)).toEqual([
      'PENDING',
      'CONFIRMED',
      'PACKED',
      'SHIPPED',
      'DELIVERED',
    ]);
    expect(done.statusHistory.at(-1)!.by).toBe(clerk.staffId);
    const audits = await AuditEntryModel.find({ action: 'order.payment_collected' }).lean();
    expect(audits).toHaveLength(2);
  });

  it('delivery failed, shipped again (no second commit), then returned and restocked', async () => {
    const o = await confirmedPod();
    await move(o, 'PACKED');
    await move(o, 'SHIPPED');
    await move(o, 'DELIVERY_FAILED');
    await move(o, 'SHIPPED');
    expect(await stockNow()).toMatchObject({ onHand: 8, reserved: 0 });
    await move(o, 'DELIVERY_FAILED');
    const returned = await move(o, 'RETURNED');
    expect(returned.returnedAt).toBeInstanceOf(Date);
    expect(returned.paymentStatus).toBe('UNPAID'); // nothing was paid: nothing to refund

    await expect(
      processing.restockReturnedOrder(manager, o._id, {
        lines: [{ variantId: variant._id.toHexString(), quantity: 3 }],
      }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    const one = await processing.restockReturnedOrder(manager, o._id, {
      lines: [{ variantId: variant._id.toHexString(), quantity: 1 }],
    });
    expect(one.restocked.map((r) => r.quantity)).toEqual([1]);
    expect((await stockNow()).onHand).toBe(9);
    const all = await processing.restockReturnedOrder(manager, o._id);
    expect(all.restocked.map((r) => r.quantity)).toEqual([1, 1]);
    expect((await stockNow()).onHand).toBe(10);
    await expect(processing.restockReturnedOrder(manager, o._id)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    const moves = await StockMovementModel.find({ type: 'RECEIVE', variantId: variant._id }).lean();
    expect(moves.map((m) => (m as { reason?: string }).reason)).toEqual(
      expect.arrayContaining(['RETURNED', 'RETURNED']),
    );
  });

  it('restocking two at once never puts back more than was ordered', async () => {
    const o = await confirmedPod();
    for (const s of ['PACKED', 'SHIPPED', 'DELIVERY_FAILED', 'RETURNED']) await move(o, s);
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => processing.restockReturnedOrder(manager, o._id)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await stockNow()).onHand).toBe(10);
  });

  it('only a returned order can be restocked', async () => {
    const o = await confirmedPod();
    await expect(processing.restockReturnedOrder(manager, o._id)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('two staff recording the full amount at once: counted once', async () => {
    const o = await confirmedPod();
    await move(o, 'PACKED');
    const results = await Promise.allSettled([cash(o, 55_000), cash(o, 55_000)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const after = await reload(o._id);
    expect([after.amountPaid, after.collections.length]).toEqual([55_000, 1]);
  });

  it('money is recorded only at handover statuses', async () => {
    const o = await place('PAY_ON_DELIVERY'); // still PENDING (no SMS code yet)
    await expect(cash(o, 1_000)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('shipping steps are refused for a pickup order and pickup steps for a delivery', async () => {
    const pickup = await confirmedPod(true);
    await move(pickup, 'PACKED');
    await expect(move(pickup, 'SHIPPED')).rejects.toMatchObject({
      code: 'DELIVERY_METHOD_MISMATCH',
    });
    await expect(
      processing.updateOrderCourier(clerk, pickup._id, { name: 'X' }),
    ).rejects.toMatchObject({ code: 'DELIVERY_METHOD_MISMATCH' });
    const delivered = await confirmedPod(false);
    await expect(move(delivered, 'PACKED', { courier: { name: 'X' } })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await move(delivered, 'PACKED');
    await expect(move(delivered, 'READY_FOR_PICKUP')).rejects.toMatchObject({
      code: 'DELIVERY_METHOD_MISMATCH',
    });
  });
});

describe('pickup', () => {
  it('ready, paid at the counter, picked up (stock leaves the shelf then)', async () => {
    const o = await confirmedPod(true);
    await move(o, 'PACKED');
    await move(o, 'READY_FOR_PICKUP');
    expect(await stockNow()).toMatchObject({ onHand: 10, reserved: 2 });
    await expect(move(o, 'PICKED_UP')).rejects.toMatchObject({ code: 'NOT_FULLY_PAID' });
    await cash(o, 50_000);
    const done = await move(o, 'PICKED_UP');
    expect(done.status).toBe('PICKED_UP');
    expect(await stockNow()).toMatchObject({ onHand: 8, reserved: 0 });
  });

  it('a paid online order is picked up without collecting money', async () => {
    const o = await paidOnline(true);
    await move(o, 'PACKED');
    await move(o, 'READY_FOR_PICKUP');
    expect((await move(o, 'PICKED_UP')).status).toBe('PICKED_UP');
  });
});

// --- cancel and refunds -----------------------------------------------------------------------

describe('cancel', () => {
  it('a pending order: stock given back, audited', async () => {
    const o = await place('PAY_ON_DELIVERY');
    const cancelled = await processing.cancelOrder(manager, o._id, 'Buyer called to cancel');
    expect(cancelled).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Buyer called to cancel',
      paymentStatus: 'UNPAID',
    });
    expect(await stockNow()).toMatchObject({ onHand: 10, reserved: 0 });
    expect((await ReservationModel.findById(o.reservationId).lean())!).toMatchObject({
      status: 'RELEASED',
      releaseReason: 'CANCELLED',
    });
    const [entry] = await AuditEntryModel.find({ action: 'order.cancel' }).lean();
    expect(entry).toMatchObject({ entityId: o._id.toHexString() });
  });

  it('a paid order: stock given back and the money is REFUND_DUE', async () => {
    const o = await paidOnline();
    await move(o, 'PACKED');
    const cancelled = await processing.cancelOrder(manager, o._id, 'Out of print ink');
    expect([cancelled.paymentStatus, cancelled.refundDueAt instanceof Date]).toEqual([
      'REFUND_DUE',
      true,
    ]);
    expect(await stockNow()).toMatchObject({ onHand: 10, reserved: 0 });
    expect((await payments.refundDueOrders()).edges.map((e) => e.node.number)).toEqual([o.number]);
  });

  it('a reason is required', async () => {
    const o = await place('PAY_ON_DELIVERY');
    await expect(processing.cancelOrder(manager, o._id, ' ')).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('a payment arriving after the cancel is flagged for refund', async () => {
    const o = await place('ONLINE');
    await processing.cancelOrder(manager, o._id, 'Buyer changed their mind');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    expect(await payments.settleFromGateway(p.providerReference!)).toBe('REFUND_DUE');
    expect(await reload(o._id)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUND_DUE' });
  });
});

describe('refunds (OWNER)', () => {
  it('partial then full: REFUNDED, flags cleared, audited', async () => {
    const o = await paidOnline();
    await processing.cancelOrder(manager, o._id, 'Cancelled');
    const refund = { method: 'MOBILE_MONEY', reference: 'MPREF1' };
    await expect(
      payments.recordOrderRefund(owner, o._id, { ...refund, amount: 60_000 }),
    ).rejects.toMatchObject({ code: 'AMOUNT_TOO_HIGH', extensions: { details: { left: 55_000 } } });
    const part = await payments.recordOrderRefund(owner, o._id, { ...refund, amount: 5_000 });
    expect([part.paymentStatus, part.amountRefunded]).toEqual(['REFUND_DUE', 5_000]);
    const full = await payments.recordOrderRefund(owner, o._id, {
      ...refund,
      amount: 50_000,
      reference: 'MPREF2',
      note: 'Rest of it',
    });
    expect([full.paymentStatus, full.amountRefunded, full.refunds.length]).toEqual([
      'REFUNDED',
      55_000,
      2,
    ]);
    await expect(
      payments.recordOrderRefund(owner, o._id, { ...refund, amount: 1 }),
    ).rejects.toMatchObject({ code: 'NOTHING_TO_REFUND' });
    expect(await AuditEntryModel.countDocuments({ action: 'order.refund' })).toBe(2);
  });

  it('a late payment refunded with the order clears its payment flag', async () => {
    const o = await place('ONLINE');
    await processing.cancelOrder(manager, o._id, 'Cancelled');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    expect((await payments.paymentIssues()).edges).toHaveLength(1);
    await expect(
      payments.recordPaymentRefund(owner, p._id, { method: 'CASH', reference: 'R-1' }),
    ).rejects.toMatchObject({ code: 'NOTHING_TO_REFUND' });
    await payments.recordOrderRefund(owner, o._id, {
      amount: 55_000,
      method: 'MOBILE_MONEY',
      reference: 'MPREF',
    });
    expect((await payments.paymentIssues()).edges).toHaveLength(0);
    expect((await PaymentModel.findById(p._id).lean())!.refund).toMatchObject({
      reference: 'MPREF',
    });
  });

  it('a payment that never counted (wrong amount) is refunded on its own', async () => {
    const o = await place('ONLINE');
    const p = (await PaymentModel.findOne({ orderId: o._id }).lean<PaymentRecord>())!;
    await gateway.simulate(p.providerReference!, 'SUCCEEDED', { amount: 100 });
    expect(await payments.settleFromGateway(p.providerReference!)).toBe('MISMATCH');
    const refunded = await payments.recordPaymentRefund(owner, p._id, {
      method: 'MOBILE_MONEY',
      reference: 'MPBACK100',
    });
    expect([refunded.refundDue, refunded.refund?.reference]).toEqual([false, 'MPBACK100']);
    await expect(
      payments.recordPaymentRefund(owner, p._id, { method: 'CASH', reference: 'again' }),
    ).rejects.toMatchObject({ code: 'NOTHING_TO_REFUND' });
    const [entry] = await AuditEntryModel.find({ action: 'payment.refund' }).lean();
    expect(entry!.after).toMatchObject({ amount: 100, reference: 'MPBACK100' });
  });

  it('a returned paid order becomes REFUND_DUE', async () => {
    const o = await paidOnline();
    for (const s of ['PACKED', 'SHIPPED', 'DELIVERY_FAILED']) await move(o, s);
    expect((await move(o, 'RETURNED')).paymentStatus).toBe('REFUND_DUE');
  });
});

// --- notes, courier, list ---------------------------------------------------------------------

describe('notes and courier', () => {
  it('notes are added in order; empty ones refused', async () => {
    const o = await confirmedPod();
    await processing.addOrderNote(clerk, o._id, 'Called the buyer, no answer');
    const after = await processing.addOrderNote(manager, o._id, 'Deliver after 5 pm');
    expect(after.notes.map((n) => n.text)).toEqual([
      'Called the buyer, no answer',
      'Deliver after 5 pm',
    ]);
    await expect(processing.addOrderNote(clerk, o._id, '  ')).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('courier details can be set later, audited', async () => {
    const o = await confirmedPod();
    const after = await processing.updateOrderCourier(clerk, o._id, {
      name: 'G4S',
      trackingReference: null,
    });
    expect(after.courier).toEqual({ name: 'G4S', trackingReference: null });
    expect(await AuditEntryModel.countDocuments({ action: 'order.courier' })).toBe(1);
  });
});

describe('listOrders', () => {
  it('filters and searches, newest first, with cursors', async () => {
    const a = await confirmedPod();
    const b = await paidOnline();
    const c = await place('PAY_ON_DELIVERY', true);
    const ids = async (args: Record<string, unknown>) =>
      (await processing.listOrders(args)).edges.map((e) => e.node.number);
    expect(await ids({})).toEqual([c.number, b.number, a.number]);
    expect(await ids({ status: ['CONFIRMED'] })).toEqual([b.number, a.number]);
    expect(await ids({ paymentStatus: ['PAID'] })).toEqual([b.number]);
    expect(await ids({ paymentMethod: 'PAY_ON_DELIVERY' })).toEqual([c.number, a.number]);
    expect(await ids({ deliveryMethod: 'PICKUP' })).toEqual([c.number]);
    expect(await ids({ search: a.number.toLowerCase() })).toEqual([a.number]);
    expect(await ids({ search: String(Number(a.number.slice(2))) })).toEqual([a.number]);
    expect(await ids({ search: b.publicCode.slice(0, 4) + '-' + b.publicCode.slice(4) })).toEqual([
      b.number,
    ]);
    expect(await ids({ search: '0712345678' })).toHaveLength(3);
    expect(await ids({ search: 'nothing' })).toEqual([]);
    expect(await ids({ from: new Date(Date.now() + 60_000) })).toEqual([]);
    const page = await processing.listOrders({ first: 2 });
    expect(page.pageInfo.hasNextPage).toBe(true);
    const next = await processing.listOrders({ first: 2, after: page.pageInfo.endCursor });
    expect(next.edges.map((e) => e.node.number)).toEqual([a.number]);
  });
});

// --- GraphQL and roles ------------------------------------------------------------------------

describe('GraphQL', () => {
  const token = async (role: 'OWNER' | 'MANAGER' | 'ORDER_STAFF' | 'PRINT_OPERATOR') =>
    (await loginAs(app, (await insertStaff(role)).email)).accessToken;

  it('ORDER_STAFF process orders and take money; only MANAGER/OWNER cancel; only OWNER refunds', async () => {
    const o = await confirmedPod();
    const id = o._id.toHexString();
    const staff = await token('ORDER_STAFF');
    const boss = await token('MANAGER');
    const own = await token('OWNER');
    const STATUS = `mutation S($id: ID!, $input: UpdateOrderStatusInput!) { updateOrderStatus(id: $id, input: $input) { status amountDue notes { text by { name } } } }`;
    const res = await gql<{ updateOrderStatus: { status: string; amountDue: number } }>(
      app,
      STATUS,
      { id, input: { status: 'PACKED' } },
      { token: staff },
    );
    expect(res.body.data?.updateOrderStatus).toMatchObject({ status: 'PACKED', amountDue: 55_000 });

    const CANCEL = 'mutation C($id: ID!) { cancelOrder(id: $id, reason: "x") { status } }';
    expect(errorCode(await gql(app, CANCEL, { id }, { token: staff }))).toBe('FORBIDDEN');

    const PAY = `mutation P($id: ID!) { recordOrderPayment(id: $id, input: { amount: 55000, method: CASH }) { paymentStatus collections { amount method by { name } } } }`;
    const paid = await gql<{ recordOrderPayment: { paymentStatus: string } }>(
      app,
      PAY,
      { id },
      { token: staff },
    );
    expect(paid.body.data?.recordOrderPayment.paymentStatus).toBe('PAID');

    expect(
      (await gql<{ cancelOrder: { status: string } }>(app, CANCEL, { id }, { token: boss })).body
        .data?.cancelOrder.status,
    ).toBe('CANCELLED');
    const REFUND = `mutation R($id: ID!) { recordOrderRefund(id: $id, input: { amount: 55000, method: CASH, reference: "RCPT-9" }) { paymentStatus refunds { reference by { name } } } }`;
    expect(errorCode(await gql(app, REFUND, { id }, { token: boss }))).toBe('FORBIDDEN');
    const refunded = await gql<{ recordOrderRefund: { paymentStatus: string } }>(
      app,
      REFUND,
      { id },
      { token: own },
    );
    expect(refunded.body.data?.recordOrderRefund.paymentStatus).toBe('REFUNDED');
  });

  it('PRINT_OPERATOR cannot see the order list', async () => {
    const res = await gql(
      app,
      '{ orders { edges { node { id } } } }',
      {},
      { token: await token('PRINT_OPERATOR') },
    );
    expect(errorCode(res)).toBe('FORBIDDEN');
  });

  it('the list loads payments for many orders in one query', async () => {
    await paidOnline();
    await paidOnline();
    const spy = vi.spyOn(PaymentModel, 'find');
    const res = await gql<{ orders: { edges: { node: { payments: unknown[] } }[] } }>(
      app,
      '{ orders { edges { node { number payments { status } } } } }',
      {},
      { token: await token('MANAGER') },
    );
    expect(res.body.data?.orders.edges.map((e) => e.node.payments.length)).toEqual([1, 1]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('order status values from the buyer side are untouched by staff fields', async () => {
    const o = await paidOnline();
    expect(o.paymentStatus).toBe(PaymentStatus.PAID);
  });
});
