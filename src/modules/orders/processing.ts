import { Types, type ClientSession } from 'mongoose';
import { dateRange } from '../../lib/dates.js';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { normalizeCode } from '../../lib/codes.js';
import { toConnection, type Connection, newestFirst } from '../../lib/pagination.js';
import { normalizeTzMobile } from '../../lib/phone.js';
import { assertTransition } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { PaymentMethod } from '../../shared/cart.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { ErrorCode } from '../../shared/error-codes.js';
import {
  MAX_NOTE_LENGTH,
  MAX_ORDER_NOTES,
  ORDER_TRANSITIONS,
  OrderChannel,
  OrderStatus,
  PaymentStatus,
  PUBLIC_CODE_LENGTH,
  STAFF_ORDER_STATUSES,
  type StaffOrderStatus,
} from '../../shared/orders.js';
import { BuyerTemplate } from '../../shared/notifications.js';
import { zObjectId, zPageArgs, zText } from '../../shared/schemas.js';
import { ReleaseReason, ReservationStatus } from '../../shared/stock.js';
import { auditSnapshot, recordAudit, type Actor } from '../audit/service.js';
import { alertRefundDue, notifyBuyer } from '../notifications/service.js';
import { ReservationModel, type ReservationRecord } from '../stock/model.js';
import { commitReservation, receiveStockIn, releaseReservation } from '../stock/service.js';
import { queuePosCall } from '../pos/calls.js';
import { ORDER_ENTITY, OrderModel, type OrderRecord } from './model.js';
import { moveOrder, movePaymentStatus } from './service.js';

type StaffActor = Extract<Actor, { type: 'STAFF' }>;

// --- reading ------------------------------------------------------------------------------------

const ListArgs = zPageArgs
  .extend({
    status: z
      .array(z.enum(Object.values(OrderStatus) as [OrderStatus]))
      .max(11)
      .nullish(),
    paymentStatus: z
      .array(z.enum(Object.values(PaymentStatus) as [PaymentStatus]))
      .max(6)
      .nullish(),
    paymentMethod: z.enum(Object.values(PaymentMethod) as [PaymentMethod]).nullish(),
    deliveryMethod: z.enum(Object.values(DeliveryMethod) as [DeliveryMethod]).nullish(),
    channel: z.enum(Object.values(OrderChannel) as [OrderChannel]).nullish(),
    from: z.date().nullish(),
    to: z.date().nullish(),
    /** An order number (W-000123), a public code (XXXX-XXXX) or the buyer's phone. */
    search: z.string().trim().min(1).max(40).nullish(),
  })
  .strict();

/** Staff order list, newest first, with filters (rule 17: cursor pagination). */
export async function listOrders(rawArgs: unknown): Promise<Connection<OrderRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  const filter: Record<string, unknown> = {};
  if (args.status?.length) filter.status = { $in: args.status };
  if (args.paymentStatus?.length) filter.paymentStatus = { $in: args.paymentStatus };
  if (args.paymentMethod) filter.paymentMethod = args.paymentMethod;
  if (args.deliveryMethod) filter['delivery.method'] = args.deliveryMethod;
  if (args.channel) filter.channel = args.channel;
  if (args.from || args.to) filter.createdAt = dateRange(args.from, args.to);
  if (args.search) {
    const raw = args.search;
    const phone = normalizeTzMobile(raw);
    const code = normalizeCode(raw);
    if (/^(W-?)?\d{1,6}$/i.test(raw)) {
      const digits = raw.replace(/\D/g, '');
      filter.number = `W-${digits.padStart(6, '0')}`;
    } else if (phone) {
      filter['customer.phone'] = phone;
    } else if (code.length === PUBLIC_CODE_LENGTH) {
      filter.publicCode = code;
    } else {
      // Nothing an order can be found by: an empty page rather than a slow scan.
      return toConnection([], args.first);
    }
  }
  return newestFirst(OrderModel, filter, args);
}

async function orderIn(id: Types.ObjectId, session: ClientSession): Promise<OrderRecord> {
  const order = await OrderModel.findById(id, null, { session }).lean<OrderRecord>();
  if (!order) throw notFound('Order');
  return order;
}

async function audit(
  actor: StaffActor,
  action: string,
  before: OrderRecord,
  after: Record<string, unknown>,
  session: ClientSession,
) {
  await recordAudit(
    {
      actor,
      action,
      entityType: ORDER_ENTITY,
      entityId: before._id,
      before: auditSnapshot({
        number: before.number,
        status: before.status,
        paymentStatus: before.paymentStatus,
      }),
      after: auditSnapshot({ number: before.number, ...after }),
    },
    session,
  );
}

/** Money taken for this order that has not been given back yet. */
export const refundable = (o: Pick<OrderRecord, 'amountPaid' | 'amountRefunded'>): number =>
  o.amountPaid - o.amountRefunded;

/** When money stays with a closed order (cancelled or returned), it must go back: REFUND_DUE. */
async function refundIfPaid(
  order: OrderRecord,
  why: 'CANCELLED' | 'RETURNED',
  session: ClientSession,
): Promise<void> {
  if (refundable(order) <= 0) return;
  if (
    order.paymentStatus === PaymentStatus.PAID ||
    order.paymentStatus === PaymentStatus.PARTIALLY_PAID
  ) {
    await movePaymentStatus(order._id, PaymentStatus.REFUND_DUE, session, {
      refundDueAt: new Date(),
    });
    await alertRefundDue(order, refundable(order), why, why.toLowerCase(), session);
  }
}

async function reservationOf(
  order: OrderRecord,
  session: ClientSession,
): Promise<ReservationRecord> {
  const r = await ReservationModel.findById(order.reservationId, null, {
    session,
  }).lean<ReservationRecord>();
  if (!r) throw notFound('Reservation');
  return r;
}

// --- status changes -----------------------------------------------------------------------------

const CourierInput = z
  .object({ name: zText(100), trackingReference: zText(100).nullish() })
  .strict();

const StatusInput = z
  .object({
    status: z.enum(STAFF_ORDER_STATUSES),
    courier: CourierInput.nullish(),
  })
  .strict();

const forDelivery: readonly StaffOrderStatus[] = [
  'SHIPPED',
  'DELIVERED',
  'DELIVERY_FAILED',
  'RETURNED',
];
const forPickup: readonly StaffOrderStatus[] = ['READY_FOR_PICKUP', 'PICKED_UP'];

/**
 * Staff move an order along the flow in spec section 6 (one state machine: anything not in
 * ORDER_TRANSITIONS is INVALID_STATUS_TRANSITION). Shipping steps only for delivery orders, pickup
 * steps only for pickup orders. DELIVERED and PICKED_UP need the order fully paid. Plain shirts
 * leave the shelf (reservation COMMITTED) at SHIPPED or PICKED_UP. RETURNED money becomes REFUND_DUE.
 */
export async function updateOrderStatus(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(StatusInput, rawInput);
  return withTransaction(async (session) => {
    const order = await orderIn(id, session);
    // The state machine first: a change that is not in the table is refused as such.
    assertTransition(ORDER_TRANSITIONS, 'order', order.status, input.status);
    const method = order.delivery.method;
    if (method === DeliveryMethod.PICKUP && forDelivery.includes(input.status)) {
      throw new AppError(ErrorCode.DELIVERY_METHOD_MISMATCH, 'This order is collected at the shop');
    }
    if (method === DeliveryMethod.DELIVERY && forPickup.includes(input.status)) {
      throw new AppError(ErrorCode.DELIVERY_METHOD_MISMATCH, 'This order is delivered');
    }
    if (input.courier && input.status !== OrderStatus.SHIPPED) {
      throw new AppError(ErrorCode.BAD_USER_INPUT, 'A courier is set only when shipping', {
        fields: { courier: 'only with SHIPPED' },
      });
    }
    if (
      (input.status === OrderStatus.DELIVERED || input.status === OrderStatus.PICKED_UP) &&
      order.paymentStatus !== PaymentStatus.PAID
    ) {
      throw new AppError(ErrorCode.NOT_FULLY_PAID, 'Record the payment first', {
        due: order.total - order.amountPaid,
      });
    }

    const now = new Date();
    const set: Record<string, unknown> = {};
    if (input.status === OrderStatus.SHIPPED) {
      set.shippedAt = now;
      if (input.courier) {
        set.courier = {
          name: input.courier.name,
          trackingReference: input.courier.trackingReference ?? null,
        };
      }
    }
    if (input.status === OrderStatus.DELIVERED || input.status === OrderStatus.PICKED_UP) {
      set.deliveredAt = now;
    }
    if (input.status === OrderStatus.RETURNED) set.returnedAt = now;

    const moved = await moveOrder(order._id, input.status, actor.staffId, session, set);
    // Plain shirts leave the shelf when shipped (the first time) or picked up.
    if (input.status === OrderStatus.SHIPPED || input.status === OrderStatus.PICKED_UP) {
      const reservation = await reservationOf(order, session);
      if (reservation.status === ReservationStatus.CONFIRMED) {
        await commitReservation(reservation._id, session, actor);
      }
    }
    if (input.status === OrderStatus.RETURNED) await refundIfPaid(moved, 'RETURNED', session);
    if (input.status === OrderStatus.SHIPPED) {
      // Keyed by the history position: shipping again after a failed delivery tells the buyer again.
      await notifyBuyer(moved, BuyerTemplate.SHIPPED, String(moved.statusHistory.length), session, {
        courierName: moved.courier?.name ?? null,
        trackingReference: moved.courier?.trackingReference ?? null,
      });
    }
    if (input.status === OrderStatus.READY_FOR_PICKUP) {
      await notifyBuyer(moved, BuyerTemplate.READY_FOR_PICKUP, 'ready', session);
    }
    return orderIn(id, session);
  });
}

/** Courier name and tracking reference of a delivery order (also set when shipping). */
export async function updateOrderCourier(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(CourierInput, rawInput);
  return withTransaction(async (session) => {
    const order = await orderIn(id, session);
    if (order.delivery.method !== DeliveryMethod.DELIVERY) {
      throw new AppError(ErrorCode.DELIVERY_METHOD_MISMATCH, 'This order is collected at the shop');
    }
    const courier = { name: input.name, trackingReference: input.trackingReference ?? null };
    await OrderModel.updateOne({ _id: id }, { $set: { courier } }, { session });
    await audit(actor, 'order.courier', order, { courier }, session);
    return orderIn(id, session);
  });
}

// --- notes --------------------------------------------------------------------------------------

/** An internal note (staff only, never shown to the buyer). */
export async function addOrderNote(
  actor: StaffActor,
  rawId: unknown,
  rawText: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const text = parseInput(z.object({ text: zText(MAX_NOTE_LENGTH) }), { text: rawText }).text;
  const note = {
    _id: new Types.ObjectId(),
    text,
    by: new Types.ObjectId(actor.staffId),
    at: new Date(),
  };
  const updated = await OrderModel.findOneAndUpdate(
    { _id: id, [`notes.${MAX_ORDER_NOTES - 1}`]: { $exists: false } },
    { $push: { notes: note } },
    { returnDocument: 'after' },
  ).lean<OrderRecord>();
  if (updated) return updated;
  if (!(await OrderModel.exists({ _id: id }))) throw notFound('Order');
  throw new AppError(ErrorCode.BAD_REQUEST, `An order keeps at most ${MAX_ORDER_NOTES} notes`);
}

// --- cancel -------------------------------------------------------------------------------------

/**
 * Cancels an order that has not left the shop (spec 6: from PENDING, CONFIRMED, PACKED or
 * READY_FOR_PICKUP). The stock hold is released; money already paid becomes REFUND_DUE (the OWNER
 * records the refund). A payment prompt still waiting that is paid later is also flagged for refund.
 * Audited.
 */
export async function cancelOrder(
  actor: StaffActor,
  rawId: unknown,
  rawReason: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const reason = parseInput(z.object({ reason: zText(500) }), { reason: rawReason }).reason;
  return withTransaction(async (session) => {
    const order = await orderIn(id, session);
    const now = new Date();
    const moved = await moveOrder(order._id, OrderStatus.CANCELLED, actor.staffId, session, {
      cancelledAt: now,
      cancelReason: reason,
    });
    const reservation = await reservationOf(order, session);
    if (
      reservation.status === ReservationStatus.HELD ||
      reservation.status === ReservationStatus.CONFIRMED
    ) {
      await releaseReservation(reservation._id, ReleaseReason.CANCELLED, session, actor);
    }
    await refundIfPaid(moved, 'CANCELLED', session);
    await notifyBuyer(moved, BuyerTemplate.CANCELLED, 'cancelled', session);
    const after = await orderIn(id, session);
    await audit(
      actor,
      'order.cancel',
      order,
      { status: after.status, paymentStatus: after.paymentStatus, reason },
      session,
    );
    return after;
  });
}

// --- returned shirts back on the shelf ----------------------------------------------------------

const RestockInput = z
  .object({
    /** Leave out to put back every shirt of the order. */
    lines: z
      .array(
        z.object({ variantId: zObjectId, quantity: z.number().int().min(1).max(10_000) }).strict(),
      )
      .min(1)
      .max(50)
      .nullish(),
  })
  .strict();

/**
 * Staff checked the shirts of a RETURNED order and mark them sellable: they go back on the shelf
 * (a RECEIVE movement, reason RETURNED, audited by the stock service). Never more than were ordered,
 * over all calls.
 */
export async function restockReturnedOrder(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown = {},
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(RestockInput, rawInput);
  return withTransaction(async (session) => {
    const order = await orderIn(id, session);
    if (order.status !== OrderStatus.RETURNED) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'Only a returned order can be restocked');
    }
    // Printed shirts never go back to sellable stock (spec section 6).
    if (order.customOrderId) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'Printed custom shirts cannot be restocked');
    }
    const ordered = new Map<string, number>();
    for (const l of order.lines)
      ordered.set(
        l.variantId.toHexString(),
        (ordered.get(l.variantId.toHexString()) ?? 0) + l.quantity,
      );
    const done = new Map<string, number>();
    for (const r of order.restocked)
      done.set(r.variantId.toHexString(), (done.get(r.variantId.toHexString()) ?? 0) + r.quantity);

    const wanted = new Map<string, number>();
    if (input.lines) {
      for (const l of input.lines)
        wanted.set(l.variantId, (wanted.get(l.variantId) ?? 0) + l.quantity);
    } else {
      for (const [v, q] of ordered)
        if (q - (done.get(v) ?? 0) > 0) wanted.set(v, q - (done.get(v) ?? 0));
    }
    if (wanted.size === 0)
      throw new AppError(ErrorCode.BAD_REQUEST, 'Every shirt is already back on the shelf');
    for (const [v, q] of wanted) {
      const left = (ordered.get(v) ?? 0) - (done.get(v) ?? 0);
      if (q > left) {
        throw new AppError(ErrorCode.BAD_USER_INPUT, 'More than the order has left to restock', {
          fields: { lines: `at most ${left} of ${v}` },
        });
      }
    }

    const now = new Date();
    const restocked = [];
    // Shirts held in the POS go back on the shelf there (one return per restock, sent by the job).
    const reservation = await ReservationModel.findById(order.reservationId, null, {
      session,
    }).lean<ReservationRecord>();
    const posReturn: { sku: string; quantity: number }[] = [];
    for (const [v, quantity] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
      const posSku = reservation?.posRequestId
        ? reservation.lines.find((l) => l.variantId.toHexString() === v)?.posSku
        : null;
      if (posSku) {
        // A plain shirt and a design printed on it are one POS SKU: one return line.
        const same = posReturn.find((r) => r.sku === posSku);
        if (same) same.quantity += quantity;
        else posReturn.push({ sku: posSku, quantity });
      } else {
        await receiveStockIn(
          actor,
          { variantId: v, quantity, reason: 'RETURNED', note: `Order ${order.number}` },
          session,
        );
      }
      restocked.push({
        variantId: new Types.ObjectId(v),
        quantity,
        by: new Types.ObjectId(actor.staffId),
        at: now,
      });
    }
    if (posReturn.length) {
      await queuePosCall(
        {
          requestId: reservation!.posRequestId!,
          op: 'RETURN',
          reference: order.number,
          returnId: `r-${order._id.toHexString()}-${order.restocked.length}`,
          lines: posReturn,
        },
        session,
      );
      await recordAudit(
        {
          actor,
          action: 'order.pos_return',
          entityType: ORDER_ENTITY,
          entityId: order._id,
          after: { lines: posReturn },
        },
        session,
      );
    }
    // Conditional on the list as it was read: a parallel restock conflicts and is retried.
    const updated = await OrderModel.updateOne(
      { _id: id, restocked: { $size: order.restocked.length } },
      { $push: { restocked: { $each: restocked } } },
      { session },
    );
    if (updated.modifiedCount !== 1)
      throw new AppError(ErrorCode.BAD_REQUEST, 'The order changed meanwhile');
    return orderIn(id, session);
  });
}
