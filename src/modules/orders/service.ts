import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { RequestMeta } from '../../graphql/context.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { formatSequence, normalizeCode, randomCode } from '../../lib/codes.js';
import { nextSequence } from '../../lib/counters.js';
import { logger } from '../../lib/logger.js';
import { duplicateKeyOn } from '../../lib/mongo-errors.js';
import { isSameMobile, zTzMobile } from '../../lib/phone.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { sha256Hex } from '../../lib/secret-token.js';
import { assertTransition, statusesLeadingTo } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import type { PosHoldAnswer } from '../pos/client.js';
import { withPosHold } from '../pos/holds.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { PaymentMethod } from '../../shared/cart.js';
import { DeliveryMethod } from '../../shared/delivery.js';
import { ErrorCode } from '../../shared/error-codes.js';
import {
  CHECKOUTS_PER_IP,
  ORDER_CODE_REQUESTS_PER_IP,
  ORDER_LIMIT_WINDOW_SECONDS,
  ORDER_NUMBER_PREFIX,
  ORDER_REFERENCE_PREFIX,
  ORDER_SEQUENCE,
  ORDER_TRANSITIONS,
  OrderChannel,
  PAYMENT_STATUS_TRANSITIONS,
  OrderStatus,
  PaymentStatus,
  PUBLIC_CODE_LENGTH,
  TRACKING_REQUESTS_PER_IP,
} from '../../shared/orders.js';
import { BuyerTemplate } from '../../shared/notifications.js';
import { zAddress, zEmail, zText } from '../../shared/schemas.js';
import { CartModel } from '../cart/model.js';
import { quoteCartRecord, requireCart, type CartQuote } from '../cart/service.js';
import { variantCost } from '../catalogue/pricing.js';
import {
  checkPhoneCode,
  createPhoneConfirmation,
  getPhoneConfirmation,
  requireConfirmed,
  resendPhoneCode,
  sendPhoneCode,
} from '../customers/confirmation.js';
import { recordCustomerFromOrder } from '../customers/service.js';
import { takeDiscountUse } from '../discounts/service.js';
import { takeLiveUnits } from '../live/service.js';
import { alertNewOrder, notifyBuyer } from '../notifications/service.js';
import { getSettings } from '../settings/service.js';
import type { ReservationRecord } from '../stock/model.js';
import { confirmReservation, onHoldExpired, reserveStock } from '../stock/service.js';
import { orderMoved, orderMoving } from './hooks.js';
import { requireOrdersOpen } from './ordering.js';
import {
  CHECKOUT_CLAIM_MS,
  CheckoutClaimModel,
  OrderModel,
  type OrderLineRecord,
  type OrderRecord,
} from './model.js';

/** Who is calling, for the per-IP limits. */
export type OrderMeta = RequestMeta;

const TOO_MANY = 'Too many requests. Try again later.';
export const orderLimits = {
  checkoutsByIp: new AttemptLimiter(
    'checkout_ip',
    CHECKOUTS_PER_IP,
    ORDER_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
  codeRequestsByIp: new AttemptLimiter(
    'order_code_ip',
    ORDER_CODE_REQUESTS_PER_IP,
    ORDER_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
  trackingByIp: new AttemptLimiter(
    'order_track_ip',
    TRACKING_REQUESTS_PER_IP,
    ORDER_LIMIT_WINDOW_SECONDS,
    TOO_MANY,
  ),
};

/** Who changed an order's status, as stored in its history. */
const BUYER = 'BUYER';
export const SYSTEM = 'SYSTEM';

// --- placing an order -------------------------------------------------------------------------

const PlaceOrderInput = z
  .object({
    cartToken: z.string().min(20).max(100),
    /** Made by the client once per checkout attempt (e.g. a UUID); repeats return the first order. */
    clientRequestId: z.string().trim().min(8).max(100),
    paymentMethod: z.enum(PaymentMethod),
    customer: z.object({ name: zText(100), phone: zTzMobile, email: zEmail.nullish() }).strict(),
    /** Pay online: another mobile-money number to pay from (the buyer's own by default). */
    paymentPhone: zTzMobile.nullish(),
    address: zAddress.nullish(),
    /** The total the buyer saw. A different total is refused, never charged. */
    expectedTotal: z.number().int().min(0),
    language: z.enum(['sw', 'en']).default('sw'),
  })
  .strict();

export interface PlacedOrder {
  order: OrderRecord;
  /** False when this request repeated one that already made the order. */
  created: boolean;
  /** Pay on delivery: whether the SMS code went out (if not, the buyer asks for a new one). */
  codeSent: boolean;
  /** Pay online: whether the payment prompt went out (if not, the buyer retries). */
  paymentStarted: boolean;
}

/**
 * Starts the online payment of a just-placed order (registered by the payments module, so orders do
 * not depend on it). Returns the order as it is afterwards, and whether the prompt went out.
 */
export type PaymentStarter = (
  order: OrderRecord,
) => Promise<{ order: OrderRecord; started: boolean }>;
let paymentStarter: PaymentStarter | null = null;
export function setPaymentStarter(starter: PaymentStarter | null): void {
  paymentStarter = starter;
}

const checkoutRefused = (code: ErrorCode, message: string, details?: Record<string, unknown>) =>
  new AppError(code, message, details);

/** The order a repeated request asks for; only for the cart that made it. */
async function repeatOf(clientRequestId: string, cartToken: string): Promise<OrderRecord | null> {
  const order = await OrderModel.findOne({ clientRequestId }).lean<OrderRecord>();
  if (!order) return null;
  if (order.cartTokenHash !== sha256Hex(cartToken)) {
    throw new AppError(ErrorCode.REQUEST_ID_REUSED, 'This clientRequestId was already used');
  }
  return order;
}

/**
 * Claims the checkout of `clientRequestId` (null: this request goes ahead). While another request
 * holds it, waits for that one: its order is returned when it makes one, and the claim is taken over
 * when it ends without one (it failed) or is stale (its server stopped).
 */
async function claimCheckout(
  clientRequestId: string,
  cartToken: string,
): Promise<OrderRecord | null> {
  const deadline = Date.now() + CHECKOUT_CLAIM_MS;
  for (;;) {
    try {
      await CheckoutClaimModel.create({ _id: clientRequestId, at: new Date() });
      return null;
    } catch (err) {
      if (!duplicateKeyOn(err)) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const order = await repeatOf(clientRequestId, cartToken);
    if (order) return order;
    if (Date.now() > deadline) {
      throw new AppError(
        ErrorCode.CHECKOUT_IN_PROGRESS,
        'This checkout is still being placed: send the same request again',
      );
    }
    await CheckoutClaimModel.deleteOne({
      _id: clientRequestId,
      at: { $lt: new Date(Date.now() - CHECKOUT_CLAIM_MS) },
    });
  }
}

function snapshotLines(quote: CartQuote): OrderLineRecord[] {
  return quote.lines.map(({ line, view, unitPrice, live, lineTotal }) => {
    // readyForCheckout guarantees every line is for sale, so view and unitPrice are set.
    const { variant, product } = view!;
    const colour = product.colours.find((c) => c._id.equals(variant.colourId))!;
    return {
      variantId: variant._id,
      productId: product._id,
      sku: variant.sku,
      productName: product.name,
      colourName: colour.name,
      size: variant.size,
      unitPrice: unitPrice!,
      unitCost: variantCost(variant, product),
      quantity: line.quantity,
      lineTotal,
      live,
    };
  });
}

/**
 * Checkout (rule 7): one transaction re-prices the cart, reserves the stock, records the customer,
 * starts the phone confirmation (pay on delivery), creates the order with snapshots and empties
 * the cart. Any failure rolls all of it back, so no stock stays reserved. The SMS goes out after
 * the commit. A repeated clientRequestId returns the first order.
 */
export async function placeOrder(rawInput: unknown, meta: OrderMeta): Promise<PlacedOrder> {
  const input = parseInput(PlaceOrderInput, rawInput);
  const earlier = await repeatOf(input.clientRequestId, input.cartToken);
  if (earlier) return { order: earlier, created: false, codeSent: false, paymentStarted: false };
  await orderLimits.checkoutsByIp.hit(ipKey(meta.ip));
  // Before anything is held in the POS: no way to pay means no order.
  requireOrdersOpen();

  let placed: { order: OrderRecord; code: string | null };
  // One attempt per clientRequestId at a time: a repeat sent meanwhile (a double click) waits for
  // the first one's order instead of taking more stock in the POS.
  const first = await claimCheckout(input.clientRequestId, input.cartToken);
  if (first) return { order: first, created: false, codeSent: false, paymentStarted: false };
  try {
    // POS mode: the cart's shirts are held in the POS first (all or none), then the order is made.
    const cart = await requireCart(input.cartToken);
    placed = await withPosHold(
      { lines: cart.lines, reference: 'Online checkout', prefix: 'w' },
      (session, posHold) => createOrder(input, session, posHold),
    );
  } catch (err) {
    // Two requests with the same id at once (a double click): the other one made the order, and
    // this one either hit the unique id or found the cart already used.
    const cartGone = err instanceof AppError && err.code === ErrorCode.NOT_FOUND;
    if (cartGone || duplicateKeyOn(err)?.index.startsWith('clientRequestId')) {
      const order = await repeatOf(input.clientRequestId, input.cartToken);
      if (order) return { order, created: false, codeSent: false, paymentStarted: false };
    }
    throw err;
  } finally {
    await CheckoutClaimModel.deleteOne({ _id: input.clientRequestId }).catch(() => undefined);
  }

  let codeSent = false;
  if (placed.code && placed.order.phoneConfirmationId) {
    try {
      await sendPhoneCode(
        {
          _id: placed.order.phoneConfirmationId,
          phone: placed.order.customer.phone,
          language: placed.order.language,
        },
        placed.code,
      );
      codeSent = true;
    } catch (err) {
      // The order stands; the buyer asks for a new code (resendOrderCode).
      logger.warn({ err, orderNumber: placed.order.number }, 'order confirmation SMS not sent');
    }
  }
  let order = placed.order;
  let paymentStarted = false;
  if (order.paymentMethod === PaymentMethod.ONLINE && paymentStarter) {
    try {
      ({ order, started: paymentStarted } = await paymentStarter(order));
    } catch (err) {
      // The order stands; the buyer retries the payment while the hold lasts.
      logger.warn({ err, orderNumber: order.number }, 'online payment not started');
    }
  }
  return { order, created: true, codeSent, paymentStarted };
}

async function createOrder(
  input: z.output<typeof PlaceOrderInput>,
  session: ClientSession,
  posHold: PosHoldAnswer | null,
): Promise<{ order: OrderRecord; code: string | null }> {
  const cart = await requireCart(input.cartToken, session);
  const quote = await quoteCartRecord(cart, session);
  if (!quote.readyForCheckout) {
    throw checkoutRefused(ErrorCode.CART_NOT_READY, 'The cart needs attention before checkout', {
      issues: quote.issues.map((i) => i.code),
      deliveryChosen: quote.delivery !== null,
    });
  }
  if (!quote.paymentMethods.includes(input.paymentMethod)) {
    throw checkoutRefused(
      ErrorCode.PAYMENT_METHOD_UNAVAILABLE,
      'This payment method is not available',
    );
  }
  if (quote.total !== input.expectedTotal) {
    throw checkoutRefused(ErrorCode.PRICE_CHANGED, 'The total has changed', { total: quote.total });
  }
  const delivery = quote.delivery!;
  if (delivery.method === DeliveryMethod.DELIVERY && !input.address) {
    throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', {
      fields: { address: 'is required for delivery' },
    });
  }

  const orderId = new Types.ObjectId();
  const now = new Date();
  const customer = await recordCustomerFromOrder(
    {
      phone: input.customer.phone,
      name: input.customer.name,
      email: input.customer.email ?? null,
      at: now,
    },
    session,
  );
  const payOnDelivery = input.paymentMethod === PaymentMethod.PAY_ON_DELIVERY;
  const confirmation = payOnDelivery
    ? await createPhoneConfirmation(
        {
          phone: customer.phone,
          purpose: 'ORDER',
          reference: orderId.toHexString(),
          language: input.language,
        },
        session,
      )
    : null;
  const settings = await getSettings(session);

  // Writes many checkouts share (the variant's stock, the live product, the discount code, the
  // order counter) come last, back to back: a transaction holds a document it wrote until it
  // commits, and a parallel checkout writing the same one waits for a retry meanwhile (a TikTok
  // live sends many at once).
  // Live prices: the units are counted in this transaction, like the stock (Feature 14).
  if (quote.live) {
    await takeLiveUnits(
      quote.live,
      quote.lines
        .filter((l) => l.live)
        .map((l) => ({ productId: l.view!.product._id, quantity: l.line.quantity })),
      customer.phone,
      session,
    );
  }
  const reservation = await reserveStock(
    {
      lines: quote.lines.map((l) => ({ variantId: l.line.variantId, quantity: l.line.quantity })),
      reference: `${ORDER_REFERENCE_PREFIX}${orderId.toHexString()}`,
      posHold,
    },
    session,
  );
  // The code's use is counted in this transaction, like the stock (Feature 16).
  if (quote.appliedDiscount) {
    await takeDiscountUse(quote.appliedDiscount.id, customer.phone, session);
  }
  const record = await newOrderRecord(session, {
    _id: orderId,
    clientRequestId: input.clientRequestId,
    cartTokenHash: cart.tokenHash,
    channel: quote.live ? OrderChannel.TIKTOK_LIVE : OrderChannel.WEB,
    liveSessionId: quote.live?.session._id ?? null,
    paymentMethod: input.paymentMethod,
    paymentPhone:
      input.paymentMethod === PaymentMethod.ONLINE ? (input.paymentPhone ?? customer.phone) : null,
    language: input.language,
    customerId: customer._id,
    customer: {
      name: input.customer.name,
      phone: customer.phone,
      email: input.customer.email ?? null,
    },
    lines: snapshotLines(quote),
    delivery: {
      method: delivery.method,
      zoneId: delivery.zone?._id ?? null,
      zoneName: delivery.zone?.name ?? null,
      fee: delivery.fee,
      standardFee: delivery.standardFee,
      freeDeliveryApplied: delivery.freeDeliveryApplied,
      estimatedDays: delivery.estimatedDays,
      address:
        delivery.method === DeliveryMethod.DELIVERY && input.address
          ? {
              area: input.address.area,
              street: input.address.street ?? null,
              landmark: input.address.landmark ?? null,
              notes: input.address.notes ?? null,
            }
          : null,
      pickupAddress: delivery.method === DeliveryMethod.PICKUP ? settings.pickupAddress : null,
    },
    subtotal: quote.subtotal,
    discount: quote.discount,
    discountCode: quote.appliedDiscount?.code ?? null,
    discountId: quote.appliedDiscount?.id ?? null,
    deliveryFee: delivery.fee,
    total: quote.total,
    reservationId: reservation._id,
    phoneConfirmationId: confirmation?.confirmation._id ?? null,
    holdExpiresAt: reservation.expiresAt!,
    at: now,
  });
  await OrderModel.create([record], { session });
  await CartModel.deleteOne({ _id: cart._id }, { session });
  return {
    order: (await OrderModel.findById(orderId, null, { session }).lean<OrderRecord>())!,
    code: confirmation?.code ?? null,
  };
}

/** What a new order must be given; everything else starts empty (no payments, notes, history). */
export type NewOrderFields = Pick<
  OrderRecord,
  | '_id'
  | 'clientRequestId'
  | 'cartTokenHash'
  | 'channel'
  | 'liveSessionId'
  | 'paymentMethod'
  | 'paymentPhone'
  | 'language'
  | 'customerId'
  | 'customer'
  | 'lines'
  | 'delivery'
  | 'subtotal'
  | 'deliveryFee'
  | 'total'
  | 'reservationId'
  | 'phoneConfirmationId'
  | 'holdExpiresAt'
> &
  Partial<
    Pick<
      OrderRecord,
      'designFee' | 'customOrderId' | 'onlineAmount' | 'discount' | 'discountCode' | 'discountId'
    >
  > & {
    at: Date;
  };

/**
 * A new PENDING, unpaid order with its staff number (W-000001, atomic counter) and a random public
 * code. Checkout and custom orders (Feature 15) both build their orders here.
 */
export async function newOrderRecord(
  session: ClientSession,
  fields: NewOrderFields,
): Promise<OrderRecord> {
  const { at, ...given } = fields;
  const seq = await nextSequence(ORDER_SEQUENCE, session);
  return {
    number: formatSequence(ORDER_NUMBER_PREFIX, seq),
    publicCode: randomCode(PUBLIC_CODE_LENGTH),
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.UNPAID,
    refundDueAt: null,
    paidAt: null,
    discount: 0,
    discountCode: null,
    discountId: null,
    designFee: 0,
    customOrderId: null,
    onlineAmount: null,
    amountPaid: 0,
    confirmedAt: null,
    expiredAt: null,
    shippedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    cancelReason: null,
    returnedAt: null,
    courier: null,
    notes: [],
    collections: [],
    refunds: [],
    amountRefunded: 0,
    restocked: [],
    statusHistory: [{ from: null, to: OrderStatus.PENDING, at, by: BUYER }],
    createdAt: at,
    updatedAt: at,
    ...given,
  };
}

// --- status changes ---------------------------------------------------------------------------

/**
 * One atomic status change through the state machine (rule 9): refused with
 * INVALID_STATUS_TRANSITION unless the table allows it from the order's status right now.
 */
export async function moveOrder(
  id: Types.ObjectId,
  to: OrderStatus,
  by: string,
  session: ClientSession,
  set: Record<string, unknown> = {},
): Promise<OrderRecord> {
  const current = await OrderModel.findById(id, null, { session }).lean<OrderRecord>();
  if (!current) throw notFound('Order');
  assertTransition(ORDER_TRANSITIONS, 'order', current.status, to);
  await orderMoving(current, to, session);
  const moved = await OrderModel.findOneAndUpdate(
    { _id: id, status: { $in: statusesLeadingTo(ORDER_TRANSITIONS, to) } },
    {
      $set: { status: to, ...set },
      $push: { statusHistory: { from: current.status, to, at: new Date(), by } },
    },
    { returnDocument: 'after', session },
  ).lean<OrderRecord>();
  if (!moved)
    throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'The order changed meanwhile');
  await orderMoved(moved, current.status, session);
  return moved;
}

/**
 * One atomic payment-status change through its own state machine (PAYMENT_STATUS_TRANSITIONS).
 * Returns null when the order is no longer in a status that may move to `to` (a parallel change
 * won); throws INVALID_STATUS_TRANSITION when the change is not in the table at all.
 */
export async function movePaymentStatus(
  id: Types.ObjectId,
  to: PaymentStatus,
  session: ClientSession,
  set: Record<string, unknown> = {},
): Promise<OrderRecord | null> {
  const current = await OrderModel.findById(id, { paymentStatus: 1 }, { session }).lean<
    Pick<OrderRecord, 'paymentStatus'>
  >();
  if (!current) throw notFound('Order');
  assertTransition(PAYMENT_STATUS_TRANSITIONS, 'payment', current.paymentStatus, to);
  return OrderModel.findOneAndUpdate(
    { _id: id, paymentStatus: { $in: statusesLeadingTo(PAYMENT_STATUS_TRANSITIONS, to) } },
    { $set: { paymentStatus: to, ...set } },
    { returnDocument: 'after', session },
  ).lean<OrderRecord>();
}

/** Hold ran out before the order was confirmed: the order expires with it (same transaction). */
onHoldExpired(async (reservation: ReservationRecord, session: ClientSession) => {
  if (!reservation.reference?.startsWith(ORDER_REFERENCE_PREFIX)) return;
  const order = await OrderModel.findOne(
    { reservationId: reservation._id },
    { status: 1 },
    { session },
  ).lean<Pick<OrderRecord, '_id' | 'status'>>();
  if (order?.status !== OrderStatus.PENDING) return;
  await moveOrder(order._id, OrderStatus.EXPIRED, SYSTEM, session, { expiredAt: new Date() });
});

// --- pay on delivery: phone confirmation ------------------------------------------------------

/** The buyer's order by its public code (any case, with or without the dash). */
export async function byPublicCode(rawCode: unknown): Promise<OrderRecord> {
  const code = typeof rawCode === 'string' ? normalizeCode(rawCode) : '';
  if (code.length !== PUBLIC_CODE_LENGTH) throw notFound('Order');
  const order = await OrderModel.findOne({ publicCode: code }).lean<OrderRecord>();
  if (!order) throw notFound('Order');
  return order;
}

/** A pay-on-delivery order still waiting for its phone code. */
function requireAwaitingCode(order: OrderRecord): Types.ObjectId {
  if (!order.phoneConfirmationId) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'This order does not need a phone code');
  }
  if (order.status === OrderStatus.EXPIRED) {
    throw new AppError(ErrorCode.ORDER_EXPIRED, 'This order expired before it was confirmed');
  }
  return order.phoneConfirmationId;
}

/**
 * Pay on delivery: the buyer types the SMS code. The code is checked outside any transaction (a
 * rollback would undo the counted try); then one transaction confirms the order and its stock.
 * Confirming an order that is already confirmed returns it.
 */
export async function confirmOrderPhone(
  publicCode: unknown,
  code: unknown,
  meta: OrderMeta,
): Promise<OrderRecord> {
  await orderLimits.codeRequestsByIp.hit(ipKey(meta.ip));
  const order = await byPublicCode(publicCode);
  const confirmationId = requireAwaitingCode(order);
  if (order.status !== OrderStatus.PENDING) return order;
  try {
    await checkPhoneCode(confirmationId, code);
  } catch (err) {
    // Already used: an earlier request checked the code but did not finish confirming the order.
    const used = err instanceof AppError && err.code === ErrorCode.CODE_ALREADY_USED;
    if (!used || (await getPhoneConfirmation(confirmationId)).status !== 'CONFIRMED') throw err;
  }
  return withTransaction(async (session) => {
    await requireConfirmed(confirmationId, session);
    const now = await OrderModel.findById(order._id, { status: 1 }, { session }).lean<
      Pick<OrderRecord, 'status'>
    >();
    if (now?.status === OrderStatus.CONFIRMED) {
      return (await OrderModel.findById(order._id, null, { session }).lean<OrderRecord>())!;
    }
    if (now?.status === OrderStatus.EXPIRED) {
      throw new AppError(ErrorCode.ORDER_EXPIRED, 'This order expired before it was confirmed');
    }
    await confirmReservation(order.reservationId, session);
    const confirmed = await moveOrder(order._id, OrderStatus.CONFIRMED, BUYER, session, {
      confirmedAt: new Date(),
    });
    await notifyBuyer(confirmed, BuyerTemplate.ORDER_CONFIRMED, 'confirmed', session);
    await alertNewOrder(confirmed, session);
    return confirmed;
  });
}

/**
 * Pay on delivery: a new SMS code (Feature 7 limits: 60 s apart, 3 at most, 5 an hour per phone).
 * Needs the order's phone too, like tracking: the answer shows the order.
 */
export async function resendOrderCode(
  publicCode: unknown,
  phone: unknown,
  meta: OrderMeta,
): Promise<OrderRecord> {
  await orderLimits.codeRequestsByIp.hit(ipKey(meta.ip));
  const order = await buyerOrder(publicCode, phone);
  const confirmationId = requireAwaitingCode(order);
  if (order.status !== OrderStatus.PENDING) {
    throw new AppError(ErrorCode.CODE_ALREADY_USED, 'This order is already confirmed');
  }
  await resendPhoneCode(confirmationId);
  return order;
}

// --- tracking and staff reads -----------------------------------------------------------------

/** Public tracking: the public code and the phone the order was placed with must both match. */
export async function trackOrder(
  publicCode: unknown,
  rawPhone: unknown,
  meta: OrderMeta,
): Promise<OrderRecord> {
  await orderLimits.trackingByIp.hit(ipKey(meta.ip));
  return buyerOrder(publicCode, rawPhone);
}

/**
 * The buyer's own order: the public code and the phone it was placed with must both match. The same
 * NOT_FOUND for a wrong code and a wrong phone: nothing to learn by guessing. Callers rate-limit.
 */
export async function buyerOrder(publicCode: unknown, rawPhone: unknown): Promise<OrderRecord> {
  const order = await byPublicCode(publicCode).catch((err: unknown) => {
    if (err instanceof AppError && err.code === ErrorCode.NOT_FOUND) return null;
    throw err;
  });
  if (!order || !isSameMobile(order.customer.phone, rawPhone)) throw notFound('Order');
  return order;
}

export async function getOrder(rawId: unknown): Promise<OrderRecord> {
  const order = await OrderModel.findById(toObjectId(rawId)).lean<OrderRecord>();
  if (!order) throw notFound('Order');
  return order;
}

export async function getOrderByNumber(rawNumber: unknown): Promise<OrderRecord> {
  const number = typeof rawNumber === 'string' ? rawNumber.trim().toUpperCase() : '';
  const order = await OrderModel.findOne({ number }).lean<OrderRecord>();
  if (!order) throw notFound('Order');
  return order;
}

/** A customer's orders, newest first (staff; capped, the full list comes with Feature 12). */
export async function ordersOfCustomer(
  customerId: Types.ObjectId,
  limit = 50,
): Promise<OrderRecord[]> {
  return OrderModel.find({ customerId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit)
    .lean<OrderRecord[]>();
}
