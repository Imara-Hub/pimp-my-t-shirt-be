import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../lib/secret-token.js';
import { MockPaymentProvider } from '../../providers/payment/mock.js';
import { setPayments } from '../../providers/payment/index.js';
import { ConsoleSms, setSms } from '../../providers/sms/index.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import { AuditEntryModel } from '../audit/model.js';
import { VariantModel, type ProductRecord, type VariantRecord } from '../catalogue/model.js';
import * as delivery from '../delivery/service.js';
import { OutboxModel } from '../notifications/model.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import * as processing from '../orders/processing.js';
import { PaymentModel, type PaymentRecord } from '../payments/model.js';
import * as payments from '../payments/service.js';
import { StaffModel } from '../staff/model.js';
import { ReservationModel, StockMovementModel, type ReservationRecord } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { UploadModel, UploadStatus } from '../uploads/model.js';
import { CustomOrderModel, type CustomOrderRecord } from './model.js';
import * as custom from './service.js';
import { actorOf, insertStaff } from '../../../test/helpers/auth.js';
import { stockedProduct } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const meta = { ip: '203.0.113.70' };
let storage: LocalStorage;
let gateway: MockPaymentProvider;
let manager: ReturnType<typeof actorOf>;
let printer: ReturnType<typeof actorOf>;
let product: ProductRecord;
let m: VariantRecord;
let l: VariantRecord;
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
    'payments',
    'payment_webhook_events',
    'mock_payment_transactions',
    'notification_outbox',
    'custom_orders',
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
  printer = actorOf(await insertStaff('PRINT_OPERATOR'));
  ({ product, m, l } = await stockedProduct(manager, { onHand: 10, price: 25_000 }));
  zoneId = (
    await delivery.createZone(manager, {
      name: { sw: 'Dar', en: 'Dar' },
      fee: 5_000,
      estimatedDays: { min: 1, max: 2 },
    })
  )._id.toHexString();
});

// --- helpers ----------------------------------------------------------------------------------

/** A READY private upload (the upload flow itself is tested in the uploads module). */
async function readyUpload(purpose: 'CUSTOMER_DESIGN' | 'CUSTOM_PREVIEW', key?: string) {
  const _id = new Types.ObjectId();
  await UploadModel.create({
    _id,
    purpose,
    status: UploadStatus.READY,
    fileName: 'design.pdf',
    declaredType: 'application/pdf',
    declaredSize: 100,
    storageKey: `private/${_id.toHexString()}`,
    contentType: 'application/pdf',
    size: 100,
    variants: [],
    uploadKeyHash: key ? sha256Hex(key) : null,
  });
  return _id.toHexString();
}

let phoneSeq = 0;
const nextPhone = () => `07${String(12_000_000 + ++phoneSeq).padStart(8, '0')}`;

async function submit(extra: Record<string, unknown> = {}, phone = nextPhone()) {
  const uploadKey = randomUUID();
  const designUploadId = await readyUpload('CUSTOMER_DESIGN', uploadKey);
  const c = await custom.submitCustomOrder(
    {
      productId: product._id.toHexString(),
      colourId: m.colourId.toHexString(),
      sizes: [
        { size: 'M', quantity: 2 },
        { size: 'L', quantity: 1 },
      ],
      prints: [{ position: 'FRONT', size: 'A4' }],
      designUploadId,
      uploadKey,
      notes: 'Logo in white',
      customer: { name: 'Asha', phone },
      delivery: { method: 'DELIVERY', zoneId, address: { area: 'Sinza' } },
      ...extra,
    },
    meta,
  );
  return { c, phone, designUploadId, uploadKey };
}

async function quote(c: CustomOrderRecord, extra: Record<string, unknown> = {}) {
  return custom.quoteCustomOrder(manager, c._id, {
    shirtUnitPrice: 20_000,
    printUnitPrice: 10_000,
    designFee: 15_000,
    previewUploadId: await readyUpload('CUSTOM_PREVIEW'),
    ...extra,
  });
}

const buyer = (c: CustomOrderRecord, phone: string) => ({ publicCode: c.publicCode, phone });

async function approved(payChoice: 'FULL' | 'DEPOSIT' = 'DEPOSIT') {
  const { c, phone } = await submit();
  const q = await quote(c);
  const a = await custom.approveCustomQuote({ ...buyer(c, phone), version: 1, payChoice }, meta);
  expect(q.status).toBe('QUOTED');
  return { c: a, phone };
}

const reload = async (id: Types.ObjectId) =>
  (await CustomOrderModel.findById(id).lean<CustomOrderRecord>())!;
const orderOf = async (c: CustomOrderRecord) =>
  (await OrderModel.findOne({ customOrderId: c._id }).sort({ _id: -1 }).lean<OrderRecord>())!;
const lastPayment = async (order: OrderRecord) =>
  (await PaymentModel.findOne({ orderId: order._id }).sort({ _id: -1 }).lean<PaymentRecord>())!;

async function payAndSettle(c: CustomOrderRecord, phone: string) {
  await custom.payCustomOrder(buyer(c, phone), meta);
  const order = await orderOf(c);
  const p = await lastPayment(order);
  await gateway.simulate(p.providerReference!, 'SUCCEEDED');
  await payments.settleFromGateway(p.providerReference!);
  return { order: (await OrderModel.findById(order._id).lean<OrderRecord>())!, payment: p };
}

const variant = async (id: Types.ObjectId) =>
  (await VariantModel.findById(id).lean<VariantRecord>())!;

// --- tests ------------------------------------------------------------------------------------

describe('submitting a design', () => {
  it('creates a SUBMITTED custom order, attaches the design and alerts staff', async () => {
    const { c, designUploadId } = await submit();
    expect(c).toMatchObject({ status: 'SUBMITTED', number: 'C-000001', paymentStatus: 'UNPAID' });
    expect(c.productName.en).toBe('Classic Tee');
    const upload = await UploadModel.findById(designUploadId).lean();
    expect(upload!.attachedTo).toEqual({ type: 'custom_order', id: c._id.toHexString() });
    expect(await OutboxModel.countDocuments({ template: 'CUSTOM_SUBMITTED' })).toBeGreaterThan(0);
  });

  it('needs the design upload key: a wrong key is NOT_FOUND', async () => {
    const designUploadId = await readyUpload('CUSTOMER_DESIGN', 'the-real-key');
    await expect(
      submit({ designUploadId, uploadKey: 'someone-elses-guess' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a design cannot be used by two custom orders', async () => {
    const first = await submit();
    await expect(
      submit({ designUploadId: first.designUploadId, uploadKey: first.uploadKey }),
    ).rejects.toMatchObject({ code: 'UPLOAD_NOT_USABLE' });
  });

  it('a size that is not for sale is SHIRT_UNAVAILABLE', async () => {
    await expect(submit({ sizes: [{ size: 'XXL', quantity: 1 }] })).rejects.toMatchObject({
      code: 'SHIRT_UNAVAILABLE',
      extensions: { details: { sizes: ['XXL'] } },
    });
  });

  it('delivery needs an address; sizes and positions once each', async () => {
    await expect(submit({ delivery: { method: 'DELIVERY', zoneId } })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    await expect(
      submit({
        sizes: [
          { size: 'M', quantity: 1 },
          { size: 'M', quantity: 1 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
  });
});

describe('quotes', () => {
  it('the server works out the delivery fee, total and deposit, and tells the buyer', async () => {
    const { c } = await submit();
    const q = await quote(c);
    expect(q.quotes[0]).toMatchObject({
      version: 1,
      units: 3,
      deliveryFee: 5_000,
      // 3 x (20 000 + 10 000) + 15 000 design + 5 000 delivery
      total: 110_000,
      depositAmount: 55_000,
    });
    expect(await OutboxModel.countDocuments({ template: 'CUSTOM_QUOTED' })).toBe(1);
    expect(await AuditEntryModel.countDocuments({ action: 'custom_order.quote' })).toBe(1);
  });

  it('the deposit is rounded up to whole shillings', async () => {
    const { c } = await submit();
    const q = await quote(c, { designFee: 1 }); // total 95 001
    expect(q.quotes[0]!.depositAmount).toBe(47_501);
  });

  it('changing a quote cancels the earlier approval', async () => {
    const { c, phone } = await approved();
    expect(c.approval).toMatchObject({ version: 1, amountDue: 55_000 });
    const again = await quote(c, { printUnitPrice: 12_000 });
    expect(again.status).toBe('QUOTED');
    expect(again.approval).toBeNull();
    // The old version can no longer be approved or paid.
    await expect(
      custom.approveCustomQuote({ ...buyer(c, phone), version: 1, payChoice: 'DEPOSIT' }, meta),
    ).rejects.toMatchObject({ code: 'QUOTE_CHANGED', extensions: { details: { version: 2 } } });
    await expect(custom.payCustomOrder(buyer(c, phone), meta)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    const ok = await custom.approveCustomQuote(
      { ...buyer(c, phone), version: 2, payChoice: 'DEPOSIT' },
      meta,
    );
    expect(ok.approval!.version).toBe(2);
  });

  it('an expired quote cannot be approved', async () => {
    const { c, phone } = await submit();
    await quote(c, { expiresInDays: 1 });
    await CustomOrderModel.updateOne(
      { _id: c._id },
      { $set: { 'quotes.0.expiresAt': new Date(Date.now() - 1000) } },
    );
    await expect(
      custom.approveCustomQuote({ ...buyer(c, phone), version: 1, payChoice: 'FULL' }, meta),
    ).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
  });

  it('the buyer can ask for changes, then staff quote again', async () => {
    const { c, phone } = await submit();
    await quote(c);
    const asked = await custom.requestCustomChanges(
      { ...buyer(c, phone), message: 'Bigger logo please' },
      meta,
    );
    expect(asked).toMatchObject({
      status: 'CHANGES_REQUESTED',
      changeRequest: 'Bigger logo please',
    });
    const again = await quote(asked, { printUnitPrice: 14_000 });
    expect(again).toMatchObject({ status: 'QUOTED', changeRequest: null });
    expect(again.quotes).toHaveLength(2);
  });

  it('a rejected order cannot be quoted', async () => {
    const { c } = await submit();
    await custom.rejectCustomOrder(manager, c._id, 'Copyrighted logo');
    await expect(quote(c)).rejects.toMatchObject({ code: 'INVALID_STATUS_TRANSITION' });
  });
});

describe('tracking', () => {
  it('needs the public code and the same phone', async () => {
    const { c, phone } = await submit();
    await expect(
      custom.trackCustomOrder({ publicCode: c.publicCode, phone: '0700000001' }, meta),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const tracked = await custom.trackCustomOrder(buyer(c, phone), meta);
    expect(tracked._id.equals(c._id)).toBe(true);
  });

  it('the preview is opened through a short-lived signed link', async () => {
    const { c } = await submit();
    const q = await quote(c);
    const link = await custom.previewLink(q.quotes[0]!);
    expect(link.url).toContain('expires=');
  });
});

describe('paying', () => {
  it('the deposit creates the order with snapshots, holds the stock and asks only the deposit', async () => {
    const { c, phone } = await approved('DEPOSIT');
    await custom.payCustomOrder(buyer(c, phone), meta);
    const order = await orderOf(c);
    expect(order).toMatchObject({
      status: 'PENDING',
      paymentMethod: 'ONLINE',
      subtotal: 90_000,
      deliveryFee: 5_000,
      designFee: 15_000,
      total: 110_000,
      onlineAmount: 55_000,
    });
    expect(order.lines.map((x) => [x.size, x.quantity, x.unitPrice])).toEqual([
      ['M', 2, 30_000],
      ['L', 1, 30_000],
    ]);
    expect((await lastPayment(order)).amount).toBe(55_000);
    expect((await variant(m._id)).reserved).toBe(2);
    expect((await reload(c._id)).orderId!.equals(order._id)).toBe(true);
  });

  it('a paid deposit confirms the order as PARTIALLY_PAID; the balance is due at handover', async () => {
    const { c, phone } = await approved('DEPOSIT');
    const { order } = await payAndSettle(c, phone);
    expect(order).toMatchObject({
      status: 'CONFIRMED',
      paymentStatus: 'PARTIALLY_PAID',
      amountPaid: 55_000,
      paidAt: null,
    });
    expect(await reload(c._id)).toMatchObject({
      status: 'APPROVED',
      paymentStatus: 'PAID_TO_ORDER',
    });
  });

  it('paying in full makes the order PAID', async () => {
    const { c, phone } = await approved('FULL');
    const { order, payment } = await payAndSettle(c, phone);
    expect(payment.amount).toBe(110_000);
    expect(order).toMatchObject({ paymentStatus: 'PAID', amountPaid: 110_000 });
  });

  it('no stock when paying: OUT_OF_STOCK and no order', async () => {
    const { c, phone } = await approved();
    await stock.writeOffStock(manager, {
      variantId: l._id.toHexString(),
      quantity: 10,
      reason: 'DAMAGED',
    });
    await expect(custom.payCustomOrder(buyer(c, phone), meta)).rejects.toMatchObject({
      code: 'OUT_OF_STOCK',
    });
    expect(await OrderModel.countDocuments({ customOrderId: c._id })).toBe(0);
    expect((await variant(m._id)).reserved).toBe(0);
  });

  it('parallel payment requests make one order', async () => {
    const { c, phone } = await approved();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => custom.payCustomOrder(buyer(c, phone), meta)),
    );
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    expect(await OrderModel.countDocuments({ customOrderId: c._id })).toBe(1);
    expect((await variant(m._id)).reserved).toBe(2);
    expect(
      await PaymentModel.countDocuments({ orderId: (await orderOf(c))._id, status: 'PENDING' }),
    ).toBe(1);
  });

  it('paid after the hold ran out with the stock still there: the order comes back', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    const order = await orderOf(c);
    const p = await lastPayment(order);
    await gateway.simulate(p.providerReference!, 'FAILED');
    await payments.settleFromGateway(p.providerReference!);
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    expect((await OrderModel.findById(order._id).lean<OrderRecord>())!.status).toBe('EXPIRED');
    // Paying again is allowed; the stock is reserved again when the money arrives.
    const { order: after } = await payAndSettle(c, phone);
    expect(after._id.equals(order._id)).toBe(true);
    expect(after).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PARTIALLY_PAID' });
    expect((await variant(m._id)).reserved).toBe(2);
  });

  it('paid after the hold ran out and the stock is gone: REFUND_DUE and staff alerted', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    const order = await orderOf(c);
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    await stock.writeOffStock(manager, {
      variantId: m._id.toHexString(),
      quantity: 10,
      reason: 'LOST',
    });
    const p = await lastPayment(order);
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    const after = (await OrderModel.findById(order._id).lean<OrderRecord>())!;
    expect(after).toMatchObject({ status: 'EXPIRED', paymentStatus: 'REFUND_DUE' });
    expect(await OutboxModel.countDocuments({ template: 'REFUND_DUE' })).toBeGreaterThan(0);
  });

  it('a prompt left unanswered is replaced when the buyer pays again', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    await expect(custom.payCustomOrder(buyer(c, phone), meta)).rejects.toMatchObject({
      code: 'PAYMENT_IN_PROGRESS',
    });
    const order = await orderOf(c);
    const first = await lastPayment(order);
    // createdAt is immutable in Mongoose: age the attempt directly.
    await PaymentModel.collection.updateOne(
      { _id: first._id },
      { $set: { createdAt: new Date(Date.now() - 10 * 60_000) } },
    );
    await custom.payCustomOrder(buyer(c, phone), meta);
    expect((await PaymentModel.findById(first._id).lean<PaymentRecord>())!).toMatchObject({
      status: 'FAILED',
      note: 'SUPERSEDED',
    });
    expect((await lastPayment(order))._id.equals(first._id)).toBe(false);
  });

  it('after the quote expires its order cannot be paid any more', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    const order = await orderOf(c);
    const p = await lastPayment(order);
    await gateway.simulate(p.providerReference!, 'FAILED');
    await payments.settleFromGateway(p.providerReference!);
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    await CustomOrderModel.updateOne(
      { _id: c._id },
      { $set: { 'quotes.0.expiresAt': new Date(Date.now() - 1000) } },
    );
    await expect(custom.payCustomOrder(buyer(c, phone), meta)).rejects.toMatchObject({
      code: 'QUOTE_EXPIRED',
    });
  });

  it('the hold just ran out but the job has not run yet: paying still works', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    const order = await orderOf(c);
    const p = await lastPayment(order);
    await gateway.simulate(p.providerReference!, 'FAILED');
    await payments.settleFromGateway(p.providerReference!);
    await OrderModel.updateOne(
      { _id: order._id },
      { $set: { holdExpiresAt: new Date(Date.now() - 1000) } },
    );
    const { order: after } = await payAndSettle(c, phone);
    expect(after).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PARTIALLY_PAID' });
  });

  it('a paid quote is locked', async () => {
    const { c, phone } = await approved();
    await payAndSettle(c, phone);
    await expect(quote(c)).rejects.toMatchObject({ code: 'QUOTE_LOCKED' });
  });

  it('an unpaid expired order is left behind by a new quote; a late payment for it is refunded', async () => {
    const { c, phone } = await approved();
    await custom.payCustomOrder(buyer(c, phone), meta);
    const old = await orderOf(c);
    const p = await lastPayment(old);
    await gateway.simulate(p.providerReference!, 'FAILED');
    await payments.settleFromGateway(p.providerReference!);
    await stock.releaseExpiredHolds(new Date(Date.now() + 3600_000));
    const requoted = await quote(c, { designFee: 20_000 });
    expect(requoted.orderId).toBeNull();
    // The gateway later reports the old attempt as paid after all.
    await gateway.simulate(p.providerReference!, 'SUCCEEDED');
    await payments.settleFromGateway(p.providerReference!);
    expect((await OrderModel.findById(old._id).lean<OrderRecord>())!).toMatchObject({
      status: 'EXPIRED',
      paymentStatus: 'REFUND_DUE',
    });
    expect((await variant(m._id)).reserved).toBe(0);
  });
});

describe('printing and handover', () => {
  it('printing needs the deposit', async () => {
    const { c, phone } = await approved();
    await expect(
      custom.updateCustomPrintStatus(printer, c._id, 'IN_PRINTING'),
    ).rejects.toMatchObject({ code: 'DEPOSIT_NOT_PAID' });
    await custom.payCustomOrder(buyer(c, phone), meta);
    await expect(
      custom.updateCustomPrintStatus(printer, c._id, 'IN_PRINTING'),
    ).rejects.toMatchObject({ code: 'DEPOSIT_NOT_PAID' });
  });

  it('printing takes the shirts off the shelf for good; packing waits for PRINTED', async () => {
    const { c, phone } = await approved();
    const { order } = await payAndSettle(c, phone);
    await expect(
      processing.updateOrderStatus(manager, order._id, { status: 'PACKED' }),
    ).rejects.toMatchObject({ code: 'NOT_PRINTED' });

    const printing = await custom.updateCustomPrintStatus(printer, c._id, 'IN_PRINTING');
    expect(printing.status).toBe('IN_PRINTING');
    const reservation = (await ReservationModel.findById(
      order.reservationId,
    ).lean<ReservationRecord>())!;
    expect(reservation.status).toBe('COMMITTED');
    expect(await variant(m._id)).toMatchObject({ onHand: 8, reserved: 0 });
    await expect(
      processing.updateOrderStatus(manager, order._id, { status: 'PACKED' }),
    ).rejects.toMatchObject({ code: 'NOT_PRINTED' });

    await custom.updateCustomPrintStatus(printer, c._id, 'PRINTED');
    await processing.updateOrderStatus(manager, order._id, { status: 'PACKED' });
    await processing.updateOrderStatus(manager, order._id, { status: 'SHIPPED' });
    await expect(
      processing.updateOrderStatus(manager, order._id, { status: 'DELIVERED' }),
    ).rejects.toMatchObject({ code: 'NOT_FULLY_PAID', extensions: { details: { due: 55_000 } } });
    await payments.recordOrderPayment(manager, order._id, { amount: 55_000, method: 'CASH' });
    const done = await processing.updateOrderStatus(manager, order._id, { status: 'DELIVERED' });
    expect(done).toMatchObject({ status: 'DELIVERED', paymentStatus: 'PAID' });
    expect(await variant(m._id)).toMatchObject({ onHand: 8, reserved: 0 });
  });

  it('printed shirts returned are never restocked', async () => {
    const { c, phone } = await approved('FULL');
    const { order } = await payAndSettle(c, phone);
    await custom.updateCustomPrintStatus(printer, c._id, 'IN_PRINTING');
    await custom.updateCustomPrintStatus(printer, c._id, 'PRINTED');
    for (const status of ['PACKED', 'SHIPPED', 'DELIVERY_FAILED', 'RETURNED'] as const) {
      await processing.updateOrderStatus(manager, order._id, { status });
    }
    await expect(processing.restockReturnedOrder(manager, order._id)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('printing stages go only forward', async () => {
    const { c, phone } = await approved();
    await payAndSettle(c, phone);
    await expect(custom.updateCustomPrintStatus(printer, c._id, 'PRINTED')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
    });
  });
});

describe('cancelling', () => {
  it('cancelling a paid custom order cancels its order, frees the stock and sets REFUND_DUE', async () => {
    const { c, phone } = await approved();
    const { order } = await payAndSettle(c, phone);
    const cancelled = await custom.cancelCustomOrder(manager, c._id, 'Buyer changed mind');
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelReason: 'Buyer changed mind' });
    expect((await OrderModel.findById(order._id).lean<OrderRecord>())!).toMatchObject({
      status: 'CANCELLED',
      paymentStatus: 'REFUND_DUE',
    });
    expect((await variant(m._id)).reserved).toBe(0);
  });

  it('after printing started, cancelling does not put the shirts back', async () => {
    const { c, phone } = await approved();
    await payAndSettle(c, phone);
    await custom.updateCustomPrintStatus(printer, c._id, 'IN_PRINTING');
    await custom.cancelCustomOrder(manager, c._id, 'Misprint');
    expect(await variant(m._id)).toMatchObject({ onHand: 8, reserved: 0 });
  });

  it('an unpaid custom order is cancelled directly and audited', async () => {
    const { c } = await submit();
    await quote(c);
    const cancelled = await custom.cancelCustomOrder(manager, c._id, 'No answer');
    expect(cancelled.status).toBe('CANCELLED');
    expect(await AuditEntryModel.countDocuments({ action: 'custom_order.cancel' })).toBe(1);
  });

  it('a design with money paid cannot be rejected (cancel instead)', async () => {
    const { c, phone } = await approved();
    await payAndSettle(c, phone);
    await expect(custom.rejectCustomOrder(manager, c._id, 'No')).rejects.toMatchObject({
      code: 'INVALID_STATUS_TRANSITION',
    });
  });
});

describe('staff list', () => {
  it('filters by status and finds by number, public code or phone', async () => {
    const a = await submit();
    const b = await submit();
    await quote(b.c);
    const quoted = await custom.listCustomOrders({ status: 'QUOTED' });
    expect(quoted.edges.map((e) => e.node._id.toHexString())).toEqual([b.c._id.toHexString()]);
    for (const search of ['C-000001', '1', a.c.publicCode, a.phone]) {
      const found = await custom.listCustomOrders({ search });
      expect(found.edges.map((e) => e.node.number)).toEqual(['C-000001']);
    }
  });
});
