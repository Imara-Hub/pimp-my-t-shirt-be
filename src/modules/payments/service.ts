import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { RequestMeta } from '../../graphql/context.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import { duplicateKeyOn } from '../../lib/mongo-errors.js';
import { type Connection, newestFirst } from '../../lib/pagination.js';
import { maskPhone, zTzMobile } from '../../lib/phone.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { assertTransition, statusesLeadingTo } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import type { PosHoldAnswer } from '../pos/client.js';
import { withPosHold } from '../pos/holds.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { getPayments, paymentsAvailable } from '../../providers/payment/index.js';
import {
  InvalidWebhookSignatureError,
  MalformedWebhookError,
  type GatewayTransaction,
} from '../../providers/payment/types.js';
import { PaymentMethod } from '../../shared/cart.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { BuyerTemplate } from '../../shared/notifications.js';
import { zPageArgs } from '../../shared/schemas.js';
import {
  CollectionMethod,
  ORDER_REFERENCE_PREFIX,
  OrderStatus,
  PaymentStatus,
  RefundMethod,
} from '../../shared/orders.js';
import {
  PAYMENT_ATTEMPT_TRANSITIONS,
  PAYMENT_CHECK_AFTER_SECONDS,
  PAYMENT_CHECK_FOR_HOURS,
  PAYMENT_LIMIT_WINDOW_SECONDS,
  PAYMENT_PROMPT_TIMEOUT_SECONDS,
  PAYMENT_RETRIES_PER_IP,
  PaymentAttemptStatus,
} from '../../shared/payments.js';
import { recordAudit, type Actor } from '../audit/service.js';
import { alertNewOrder, alertRefundDue, notifyBuyer } from '../notifications/service.js';
import { mayReviveOrder } from '../orders/hooks.js';
import { ORDER_ENTITY, OrderModel, type OrderRecord } from '../orders/model.js';
import {
  buyerOrder,
  movePaymentStatus,
  moveOrder,
  setPaymentStarter,
  SYSTEM,
} from '../orders/service.js';
import { confirmReservation, reserveStock } from '../stock/service.js';
import { PaymentModel, WebhookEventModel, type PaymentRecord } from './model.js';

export const paymentLimits = {
  retriesByIp: new AttemptLimiter(
    'payment_retry_ip',
    PAYMENT_RETRIES_PER_IP,
    PAYMENT_LIMIT_WINDOW_SECONDS,
    'Too many requests. Try again later.',
  ),
};

/** Stock refusals that mean "no stock for this order any more" when re-reserving a late payment. */
const STOCK_GONE = new Set<string>([ErrorCode.OUT_OF_STOCK, ErrorCode.NOT_FOUND]);

// --- attempts -----------------------------------------------------------------------------------

/** One atomic attempt-status change (rule 9); null when a parallel change already moved it. */
async function moveAttempt(
  payment: Pick<PaymentRecord, '_id' | 'status'>,
  to: PaymentAttemptStatus,
  session: ClientSession | null,
  set: Partial<PaymentRecord> = {},
): Promise<PaymentRecord | null> {
  assertTransition(PAYMENT_ATTEMPT_TRANSITIONS, 'payment attempt', payment.status, to);
  return PaymentModel.findOneAndUpdate(
    { _id: payment._id, status: { $in: statusesLeadingTo(PAYMENT_ATTEMPT_TRANSITIONS, to) } },
    { $set: { status: to, ...set } },
    { returnDocument: 'after', session },
  ).lean<PaymentRecord>();
}

/** The order's payment in progress ended without money: it can be paid again (UNPAID). */
async function backToUnpaid(orderId: Types.ObjectId, session: ClientSession): Promise<void> {
  const order = await OrderModel.findById(orderId, { paymentStatus: 1 }, { session });
  if (order?.paymentStatus === PaymentStatus.PENDING) {
    await movePaymentStatus(orderId, PaymentStatus.UNPAID, session);
  }
}

/** An attempt that will not be paid: it fails, and the order can be paid again (UNPAID). */
async function failAttempt(payment: PaymentRecord, note: string): Promise<void> {
  await withTransaction(async (session) => {
    const failed = await moveAttempt(payment, PaymentAttemptStatus.FAILED, session, {
      note,
      settledAt: new Date(),
    });
    if (failed) await backToUnpaid(payment.orderId, session);
  });
}

const reloadOrder = async (id: Types.ObjectId): Promise<OrderRecord> => {
  const order = await OrderModel.findById(id).lean<OrderRecord>();
  if (!order) throw notFound('Order');
  return order;
};

const holdActive = (order: OrderRecord, now: Date) =>
  order.status === OrderStatus.PENDING &&
  order.holdExpiresAt !== null &&
  order.holdExpiresAt.getTime() > now.getTime();

/**
 * Sends the mobile-money prompt for an online order that is PENDING, unpaid and still held. One
 * attempt at a time per order (unique index): a second one is PAYMENT_IN_PROGRESS. The attempt is
 * recorded first, then the gateway is called outside any transaction; if the gateway refuses, the
 * attempt fails and the order is UNPAID again (the buyer retries).
 */
export interface StartOptions {
  /**
   * Custom orders only: an EXPIRED order may still be paid; its stock is reserved again when the
   * money arrives, or the money becomes REFUND_DUE (spec Feature 15).
   */
  allowExpired?: boolean;
}

export async function startPayment(
  order: OrderRecord,
  phone?: string,
  options: StartOptions = {},
): Promise<PaymentRecord> {
  const now = new Date();
  if (order.paymentMethod !== PaymentMethod.ONLINE) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'This order is paid on delivery');
  }
  if (order.paymentStatus === PaymentStatus.PAID) {
    throw new AppError(ErrorCode.ALREADY_PAID, 'This order is already paid');
  }
  if (order.paymentStatus === PaymentStatus.PENDING) {
    throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
  }
  if (order.paymentStatus !== PaymentStatus.UNPAID) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'This order cannot be paid now');
  }
  const payableExpired =
    options.allowExpired === true &&
    (order.status === OrderStatus.EXPIRED || order.status === OrderStatus.PENDING);
  if (!payableExpired && (order.status === OrderStatus.EXPIRED || !holdActive(order, now))) {
    throw new AppError(ErrorCode.ORDER_EXPIRED, 'The order expired. Place it again.');
  }
  const provider = getPayments();
  const payPhone = phone ?? order.paymentPhone ?? order.customer.phone;

  let payment: PaymentRecord;
  try {
    payment = await withTransaction(async (session) => {
      const moved = await movePaymentStatus(order._id, PaymentStatus.PENDING, session, {
        paymentPhone: payPhone,
      });
      if (!moved) throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
      const [created] = await PaymentModel.create(
        [
          {
            orderId: order._id,
            provider: provider.name,
            providerReference: null,
            // The deposit of a custom order; the total otherwise.
            amount: order.onlineAmount ?? order.total,
            currency: 'TZS',
            phone: payPhone,
            status: PaymentAttemptStatus.PENDING,
            refundDue: false,
            note: null,
            reported: null,
            lastCheckedAt: null,
            settledAt: null,
            refund: null,
          },
        ],
        { session },
      );
      return created!.toObject<PaymentRecord>();
    });
  } catch (err) {
    if (duplicateKeyOn(err)?.collection === 'payments') {
      throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
    }
    if (err instanceof AppError && err.code === ErrorCode.INVALID_STATUS_TRANSITION) {
      throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
    }
    throw err;
  }

  try {
    const { providerReference } = await provider.initiate({
      reference: payment._id.toHexString(),
      amount: payment.amount,
      currency: 'TZS',
      phone: payPhone,
      description: `Pimp My T-shirt ${order.number}`,
    });
    const saved = await PaymentModel.findOneAndUpdate(
      { _id: payment._id, providerReference: null },
      { $set: { providerReference } },
      { returnDocument: 'after' },
    ).lean<PaymentRecord>();
    logger.info({ orderNumber: order.number, phone: maskPhone(payPhone) }, 'payment prompt sent');
    return saved ?? payment;
  } catch (err) {
    logger.warn({ err, orderNumber: order.number }, 'payment gateway refused the prompt');
    await failAttempt(payment, 'START_FAILED');
    throw new AppError(ErrorCode.PAYMENT_START_FAILED, 'The payment could not be started');
  }
}

// Checkout starts the payment of an online order right after it is placed.
setPaymentStarter(async (order) => {
  try {
    await startPayment(order);
    return { order: await reloadOrder(order._id), started: true };
  } catch (err) {
    if (err instanceof AppError) {
      return { order: await reloadOrder(order._id), started: false };
    }
    throw err;
  }
});

const RetryInput = z
  .object({ publicCode: z.string(), phone: z.string(), paymentPhone: zTzMobile.nullish() })
  .strict();

/**
 * The buyer pays again (a failed or unanswered prompt), while the hold lasts. Needs the public code
 * and the order's phone (like tracking). A prompt still waiting is PAYMENT_IN_PROGRESS, unless it
 * has gone unanswered for PAYMENT_PROMPT_TIMEOUT_SECONDS: then the gateway is asked once more, and
 * if it still has no answer the old attempt is given up (a late success on it is still honoured).
 */
export async function retryOrderPayment(
  rawInput: unknown,
  meta: RequestMeta,
): Promise<OrderRecord> {
  await paymentLimits.retriesByIp.hit(ipKey(meta.ip));
  const input = parseInput(RetryInput, rawInput);
  const order = await buyerOrder(input.publicCode, input.phone);
  if (await clearStalePrompt(order)) return await reloadOrder(order._id);
  const fresh = await reloadOrder(order._id);
  await startPayment(fresh, input.paymentPhone ?? undefined);
  return await reloadOrder(order._id);
}

/**
 * Before a new prompt: a prompt still waiting is PAYMENT_IN_PROGRESS, unless it has gone unanswered
 * for PAYMENT_PROMPT_TIMEOUT_SECONDS: then the gateway is asked once more, and if it still has no
 * answer the old attempt is given up (a late success on it is still honoured). True when that
 * check found the order paid (no new prompt is needed).
 */
export async function clearStalePrompt(order: OrderRecord): Promise<boolean> {
  if (order.paymentStatus !== PaymentStatus.PENDING) return false;
  const active = await PaymentModel.findOne({
    orderId: order._id,
    status: PaymentAttemptStatus.PENDING,
  }).lean<PaymentRecord>();
  if (!active) return false;
  const age = (Date.now() - active.createdAt.getTime()) / 1000;
  if (age < PAYMENT_PROMPT_TIMEOUT_SECONDS) {
    throw new AppError(ErrorCode.PAYMENT_IN_PROGRESS, 'A payment is in progress');
  }
  const outcome = await checkAttempt(active);
  if (outcome === 'SUCCEEDED' || outcome === 'SUCCEEDED_LATE') return true;
  if (outcome === 'STILL_PENDING') await failAttempt(active, 'SUPERSEDED');
  return false;
}

// --- settling from the gateway ------------------------------------------------------------------

export type SettleOutcome =
  | 'SUCCEEDED'
  | 'SUCCEEDED_LATE'
  | 'REFUND_DUE'
  | 'ALREADY_SETTLED'
  | 'FAILED'
  | 'MISMATCH'
  | 'STILL_PENDING'
  | 'NOT_AT_GATEWAY'
  | 'UNKNOWN_PAYMENT';

/** What the gateway says must match what we asked for: reference, amount and currency. */
function mismatchOf(payment: PaymentRecord, tx: GatewayTransaction): string | null {
  if (tx.reference !== payment._id.toHexString()) return 'REFERENCE';
  if (tx.amount !== payment.amount) return 'AMOUNT';
  if (tx.currency !== payment.currency) return 'CURRENCY';
  return null;
}

/**
 * The payment's transaction, as the gateway has it. Never the webhook body or the browser (rule 8).
 * A webhook can arrive before we stored the gateway's id: then the gateway's own `reference` (our
 * payment id) finds the attempt.
 */
async function attemptFor(
  provider: string,
  providerReference: string,
  tx: GatewayTransaction,
): Promise<PaymentRecord | null> {
  const byGatewayId = await PaymentModel.findOne({
    provider,
    providerReference,
  }).lean<PaymentRecord>();
  if (byGatewayId) return byGatewayId;
  if (!Types.ObjectId.isValid(tx.reference)) return null;
  return PaymentModel.findOneAndUpdate(
    { _id: new Types.ObjectId(tx.reference), provider, providerReference: null },
    { $set: { providerReference } },
    { returnDocument: 'after' },
  ).lean<PaymentRecord>();
}

/** Asks the gateway about one transaction and applies the answer. Safe to run many times at once. */
export async function settleFromGateway(providerReference: string): Promise<SettleOutcome> {
  const provider = getPayments();
  const tx = await provider.verify(providerReference);
  if (!tx) return 'NOT_AT_GATEWAY';
  const payment = await attemptFor(provider.name, providerReference, tx);
  if (!payment) {
    logger.warn({ provider: provider.name }, 'gateway transaction for no known payment');
    return 'UNKNOWN_PAYMENT';
  }
  return applyGatewayAnswer(payment, tx);
}

/** Checks one attempt with the gateway (the job and the retry use it). */
async function checkAttempt(payment: PaymentRecord): Promise<SettleOutcome> {
  if (!payment.providerReference) return 'STILL_PENDING';
  const tx = await getPayments().verify(payment.providerReference);
  if (!tx) return 'NOT_AT_GATEWAY';
  return applyGatewayAnswer(payment, tx);
}

async function applyGatewayAnswer(
  payment: PaymentRecord,
  tx: GatewayTransaction,
): Promise<SettleOutcome> {
  if (tx.status === 'PENDING') return 'STILL_PENDING';

  const wasActive = payment.status === PaymentAttemptStatus.PENDING;
  const mismatch = mismatchOf(payment, tx);
  if (mismatch) {
    if (!wasActive && payment.status !== PaymentAttemptStatus.FAILED) return 'ALREADY_SETTLED';
    if (!wasActive && tx.status !== 'SUCCEEDED') return 'ALREADY_SETTLED';
    // Money that does not match is not accepted; staff look at it (and refund it if it arrived).
    await withTransaction(async (session) => {
      const moved = await moveAttempt(payment, PaymentAttemptStatus.MISMATCH, session, {
        note: `MISMATCH_${mismatch}`,
        refundDue: tx.status === 'SUCCEEDED',
        reported: { reference: tx.reference, amount: tx.amount, currency: tx.currency },
        settledAt: new Date(),
      });
      if (!moved) return;
      if (tx.status === 'SUCCEEDED') {
        const closed = await OrderModel.findById(payment.orderId, null, {
          session,
        }).lean<OrderRecord>();
        if (closed) {
          await alertRefundDue(
            closed,
            tx.amount,
            `MISMATCH_${mismatch}`,
            `payment:${payment._id.toHexString()}`,
            session,
          );
        }
      }
      if (wasActive) await backToUnpaid(payment.orderId, session);
    });
    logger.warn({ paymentId: payment._id.toHexString(), mismatch }, 'payment does not match');
    return 'MISMATCH';
  }

  if (tx.status === 'FAILED') {
    if (!wasActive) return 'ALREADY_SETTLED';
    await failAttempt(payment, 'GATEWAY_FAILED');
    return 'FAILED';
  }

  // SUCCEEDED, and it matches.
  if (payment.status === PaymentAttemptStatus.SUCCEEDED) return 'ALREADY_SETTLED';
  if (payment.status === PaymentAttemptStatus.MISMATCH) return 'ALREADY_SETTLED';
  // A late payment on an EXPIRED order takes its stock again; in POS mode that is a new POS hold,
  // given back if the order does not come back after all.
  const order = await OrderModel.findById(payment.orderId, { status: 1, lines: 1, number: 1 }).lean<
    Pick<OrderRecord, 'status' | 'lines' | 'number'>
  >();
  const expired = order?.status === OrderStatus.EXPIRED;
  try {
    return await withPosHold(
      {
        lines: expired ? order.lines : [],
        reference: order?.number ?? 'Online order',
        prefix: 'late',
      },
      (session, posHold) => paySucceeded(payment, session, true, posHold),
      (outcome) => outcome === 'SUCCEEDED_LATE',
    );
  } catch (err) {
    if (!(err instanceof AppError) || !STOCK_GONE.has(err.code)) throw err;
    // Paid after the hold ran out, and the stock is gone: the money must go back.
    return withTransaction((session) => paySucceeded(payment, session, false));
  }
}

/**
 * A matching successful payment, in one transaction. The attempt moves first (a conditional write),
 * so two webhooks for the same payment conflict and the second finds it already settled.
 * `reserveAgain`: an EXPIRED order tries to take its stock again; when that fails the caller retries
 * with false, and the order is marked REFUND_DUE.
 */
async function paySucceeded(
  payment: PaymentRecord,
  session: ClientSession,
  reserveAgain: boolean,
  posHold: PosHoldAnswer | null = null,
): Promise<SettleOutcome> {
  const now = new Date();
  const settled = await moveAttempt(payment, PaymentAttemptStatus.SUCCEEDED, session, {
    settledAt: now,
  });
  if (!settled) return 'ALREADY_SETTLED';
  const order = await OrderModel.findById(payment.orderId, null, { session }).lean<OrderRecord>();
  if (!order) throw notFound('Order');

  const refundDue = async (why: string): Promise<SettleOutcome> => {
    await PaymentModel.updateOne(
      { _id: payment._id },
      { $set: { refundDue: true, note: why } },
      { session },
    );
    // The order takes this money only when it holds none it keeps: an order already paid (or part
    // paid) or already refunded is left as it is, and this payment is refunded on its own.
    if (order.paymentStatus === PaymentStatus.REFUND_DUE) {
      await OrderModel.updateOne(
        { _id: order._id },
        { $inc: { amountPaid: payment.amount }, $set: { refundDueAt: now } },
        { session },
      );
    } else if (
      order.paymentStatus === PaymentStatus.UNPAID ||
      order.paymentStatus === PaymentStatus.PENDING
    ) {
      await movePaymentStatus(order._id, PaymentStatus.REFUND_DUE, session, {
        refundDueAt: now,
        amountPaid: order.amountPaid + payment.amount,
      });
    }
    // Staff alert (email, outbox) and the paymentIssues / refundDueOrders lists.
    await alertRefundDue(
      order,
      payment.amount,
      why,
      `payment:${payment._id.toHexString()}`,
      session,
    );
    logger.warn({ orderNumber: order.number, why }, 'payment must be refunded');
    return 'REFUND_DUE';
  };

  // Paid twice (another attempt already paid the order, or its deposit): this money goes back.
  if (
    order.paymentStatus === PaymentStatus.PAID ||
    order.paymentStatus === PaymentStatus.PARTIALLY_PAID
  ) {
    return refundDue('ALREADY_PAID');
  }
  // The order's money was already given back (e.g. cancelled and refunded): this goes back too.
  if (order.paymentStatus === PaymentStatus.REFUNDED) return refundDue('ORDER_REFUNDED');

  // A deposit leaves the balance for the handover: PARTIALLY_PAID.
  const amountPaid = order.amountPaid + payment.amount;
  const fully = amountPaid >= order.total;
  const paidStatus = fully ? PaymentStatus.PAID : PaymentStatus.PARTIALLY_PAID;
  const paid = { amountPaid, paidAt: fully ? now : null };
  if (order.status === OrderStatus.PENDING) {
    await confirmReservation(order.reservationId, session);
    await movePaymentStatus(order._id, paidStatus, session, paid);
    const confirmed = await moveOrder(order._id, OrderStatus.CONFIRMED, SYSTEM, session, {
      confirmedAt: now,
    });
    await paidNotices(confirmed, payment.amount, session);
    return 'SUCCEEDED';
  }
  const revive =
    order.status === OrderStatus.EXPIRED && reserveAgain && (await mayReviveOrder(order, session));
  if (revive) {
    // The only way out of EXPIRED (spec 6): the stock is still there.
    const reservation = await reserveStock(
      {
        lines: order.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
        reference: `${ORDER_REFERENCE_PREFIX}${order._id.toHexString()}`,
        posHold,
      },
      session,
    );
    await confirmReservation(reservation._id, session);
    await movePaymentStatus(order._id, paidStatus, session, paid);
    await moveOrder(order._id, OrderStatus.CONFIRMED, SYSTEM, session, {
      confirmedAt: now,
      reservationId: reservation._id,
      holdExpiresAt: null,
    });
    await paidNotices(
      (await OrderModel.findById(order._id, null, { session }).lean<OrderRecord>())!,
      payment.amount,
      session,
    );
    return 'SUCCEEDED_LATE';
  }
  // Expired and its stock is gone (reserveAgain false), or it may not come back (e.g. re-quoted).
  const expiredNoStock = order.status === OrderStatus.EXPIRED && !reserveAgain;
  return refundDue(expiredNoStock ? 'EXPIRED_NO_STOCK' : 'ORDER_CLOSED');
}

/** Paid online: the buyer's receipt (which also says the order is confirmed) and the staff alert. */
async function paidNotices(order: OrderRecord, amount: number, session: ClientSession) {
  await notifyBuyer(order, BuyerTemplate.PAYMENT_RECEIVED, 'online', session, { amount });
  await alertNewOrder(order, session);
}

// --- webhooks -----------------------------------------------------------------------------------

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * A gateway webhook. Checks the signature on the raw bytes, records the event by its unique id
 * (a duplicate is answered 200 and ignored), then asks the gateway for the transaction and applies
 * that answer. A handling that throws leaves the event unprocessed and answers 500, so the
 * gateway's own retry handles it again.
 */
export async function handleWebhook(
  providerName: string,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<WebhookResult> {
  const provider = getPayments();
  // No gateway (PAYMENT_DRIVER=none): there is no webhook to receive.
  if (!paymentsAvailable() || providerName !== provider.name) {
    return { status: 404, body: { error: 'NOT_FOUND' } };
  }
  let notice;
  try {
    notice = provider.parseWebhook(Buffer.isBuffer(rawBody) ? rawBody : Buffer.alloc(0), headers);
  } catch (err) {
    if (err instanceof InvalidWebhookSignatureError) {
      logger.warn({ provider: provider.name }, 'webhook with a bad signature');
      return { status: 401, body: { error: 'INVALID_SIGNATURE' } };
    }
    if (err instanceof MalformedWebhookError)
      return { status: 400, body: { error: 'BAD_REQUEST' } };
    throw err;
  }

  const event = await WebhookEventModel.findOneAndUpdate(
    { provider: provider.name, eventId: notice.eventId },
    {
      $setOnInsert: {
        providerReference: notice.providerReference,
        receivedAt: new Date(),
        processedAt: null,
        outcome: null,
      },
    },
    { upsert: true, returnDocument: 'after' },
  ).catch(async (err: unknown) => {
    // Two copies at the same moment: the loser reads the winner's record.
    if (!duplicateKeyOn(err)) throw err;
    return WebhookEventModel.findOne({ provider: provider.name, eventId: notice.eventId });
  });
  if (event?.processedAt) return { status: 200, body: { received: true, duplicate: true } };

  const outcome = await settleFromGateway(notice.providerReference);
  await WebhookEventModel.updateOne(
    { provider: provider.name, eventId: notice.eventId },
    { $set: { processedAt: new Date(), outcome } },
  );
  return { status: 200, body: { received: true, outcome } };
}

// --- the job ------------------------------------------------------------------------------------

/**
 * Every minute: asks the gateway about attempts still waiting after PAYMENT_CHECK_AFTER_SECONDS (a
 * missed webhook). Each attempt is claimed with a conditional update of `lastCheckedAt`, so two
 * servers do not ask about the same one at once; settling is safe to repeat anyway. An attempt the
 * gateway never acknowledged, or with no answer after PAYMENT_CHECK_FOR_HOURS, is given up.
 */
export async function checkPendingPayments(
  now = new Date(),
  batch = 50,
): Promise<{ checked: number; settled: number }> {
  const checkBefore = new Date(now.getTime() - PAYMENT_CHECK_AFTER_SECONDS * 1000);
  const giveUpBefore = new Date(now.getTime() - PAYMENT_CHECK_FOR_HOURS * 3600 * 1000);
  let checked = 0;
  let settled = 0;
  for (let i = 0; i < batch; i++) {
    const payment = await PaymentModel.findOneAndUpdate(
      {
        status: PaymentAttemptStatus.PENDING,
        createdAt: { $lt: checkBefore },
        $or: [{ lastCheckedAt: null }, { lastCheckedAt: { $lt: checkBefore } }],
      },
      { $set: { lastCheckedAt: now } },
      { sort: { createdAt: 1 }, returnDocument: 'after' },
    ).lean<PaymentRecord>();
    if (!payment) break;
    checked++;
    try {
      const outcome = await checkAttempt(payment);
      if (outcome === 'STILL_PENDING' || outcome === 'NOT_AT_GATEWAY') {
        if (!payment.providerReference || payment.createdAt < giveUpBefore) {
          await failAttempt(payment, payment.providerReference ? 'NO_ANSWER' : 'NOT_STARTED');
          settled++;
        }
      } else {
        settled++;
      }
    } catch (err) {
      logger.error({ err, paymentId: payment._id.toHexString() }, 'payment check failed');
    }
  }
  return { checked, settled };
}

// --- staff reads --------------------------------------------------------------------------------

/**
 * Money staff must give back: payments flagged refundDue (paid twice, paid a closed order, or
 * reported with the wrong amount, currency or reference). Newest first.
 */
export async function paymentIssues(rawArgs: unknown = {}): Promise<Connection<PaymentRecord>> {
  const args = parseInput(zPageArgs, rawArgs);
  return newestFirst(PaymentModel, { refundDue: true }, args);
}

/** Orders whose money must be given back (Feature 12 records the refund). Newest first. */
export async function refundDueOrders(rawArgs: unknown = {}): Promise<Connection<OrderRecord>> {
  const args = parseInput(zPageArgs, rawArgs);
  return newestFirst(
    OrderModel,
    {
      paymentStatus: PaymentStatus.REFUND_DUE,
    },
    args,
  );
}

/** Whether the buyer may (re)start the payment now (storefront button). */
export const canRetryPayment = (order: OrderRecord, now = new Date()): boolean =>
  order.paymentMethod === PaymentMethod.ONLINE &&
  order.paymentStatus === PaymentStatus.UNPAID &&
  holdActive(order, now);

// --- money at handover and refunds (Feature 12) -------------------------------------------------

type StaffActor = Extract<Actor, { type: 'STAFF' }>;

const zReference = z.string().trim().min(3).max(100);

const CollectionInput = z
  .object({
    amount: z.number().int().min(1).max(100_000_000),
    method: z.enum(Object.values(CollectionMethod) as [CollectionMethod]),
    /** Required for mobile money: the transaction id on the buyer's or the shop's phone. */
    reference: zReference.nullish(),
  })
  .strict()
  .refine((v) => v.method !== CollectionMethod.MOBILE_MONEY || !!v.reference, {
    message: 'required for mobile money',
    path: ['reference'],
  });

/** Order statuses where staff hand the shirts over and take the money. */
const HANDOVER = new Set<string>([
  OrderStatus.CONFIRMED,
  OrderStatus.PACKED,
  OrderStatus.SHIPPED,
  OrderStatus.READY_FOR_PICKUP,
  OrderStatus.DELIVERY_FAILED,
]);

/**
 * Staff record cash or mobile money taken at delivery or pickup. Never more than is left to pay
 * (AMOUNT_TOO_HIGH). The order becomes PARTIALLY_PAID or PAID. Conditional on the amount paid as
 * read, so two staff recording at once cannot both count. Audited.
 */
export async function recordOrderPayment(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(CollectionInput, rawInput);
  return withTransaction(async (session) => {
    const order = await OrderModel.findById(id, null, { session }).lean<OrderRecord>();
    if (!order) throw notFound('Order');
    if (!HANDOVER.has(order.status)) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'Money is recorded at delivery or pickup');
    }
    const due = order.total - order.amountPaid;
    if (
      order.paymentStatus !== PaymentStatus.UNPAID &&
      order.paymentStatus !== PaymentStatus.PARTIALLY_PAID
    ) {
      throw new AppError(ErrorCode.ALREADY_PAID, 'Nothing is left to pay');
    }
    if (input.amount > due) {
      throw new AppError(ErrorCode.AMOUNT_TOO_HIGH, 'More than is left to pay', { due });
    }
    const amountPaid = order.amountPaid + input.amount;
    const collection = {
      _id: new Types.ObjectId(),
      amount: input.amount,
      method: input.method,
      reference: input.reference ?? null,
      by: new Types.ObjectId(actor.staffId),
      at: new Date(),
    };
    const pushed = await OrderModel.updateOne(
      { _id: id, amountPaid: order.amountPaid },
      { $push: { collections: collection } },
      { session },
    );
    if (pushed.modifiedCount !== 1) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'The order changed meanwhile');
    }
    const to = amountPaid === order.total ? PaymentStatus.PAID : PaymentStatus.PARTIALLY_PAID;
    const extra = { amountPaid, ...(to === PaymentStatus.PAID ? { paidAt: collection.at } : {}) };
    if (to === order.paymentStatus) {
      await OrderModel.updateOne({ _id: id }, { $set: extra }, { session });
    } else {
      await movePaymentStatus(id, to, session, extra);
    }
    if (to === PaymentStatus.PAID) {
      await notifyBuyer(order, BuyerTemplate.PAYMENT_RECEIVED, 'collected', session, {
        amount: order.total,
      });
    }
    await recordAudit(
      {
        actor,
        action: 'order.payment_collected',
        entityType: ORDER_ENTITY,
        entityId: id,
        before: {
          number: order.number,
          paymentStatus: order.paymentStatus,
          amountPaid: order.amountPaid,
        },
        after: {
          number: order.number,
          paymentStatus: to,
          amountPaid,
          method: input.method,
          reference: input.reference ?? null,
        },
      },
      session,
    );
    return (await OrderModel.findById(id, null, { session }).lean<OrderRecord>())!;
  });
}

/** How money was given back: the same for an order refund and a single payment's refund. */
const PaymentRefundInput = z
  .object({
    method: z.enum(Object.values(RefundMethod) as [RefundMethod]),
    reference: zReference,
    note: z.string().trim().min(1).max(500).nullish(),
  })
  .strict();

const RefundInput = PaymentRefundInput.extend({
  amount: z.number().int().min(1).max(100_000_000),
}).strict();

/**
 * OWNER records money given back for a REFUND_DUE order (cancelled, returned, or paid after the
 * hold ran out with no stock). The gateway has no refund API yet, so this is a manual refund with a
 * reference. Partial refunds add up; when everything paid is back, the order is REFUNDED (and the
 * payments that made it so are no longer flagged). Audited.
 */
export async function recordOrderRefund(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<OrderRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(RefundInput, rawInput);
  return withTransaction(async (session) => {
    const order = await OrderModel.findById(id, null, { session }).lean<OrderRecord>();
    if (!order) throw notFound('Order');
    if (order.paymentStatus !== PaymentStatus.REFUND_DUE) {
      throw new AppError(ErrorCode.NOTHING_TO_REFUND, 'This order has no refund due');
    }
    const left = order.amountPaid - order.amountRefunded;
    if (input.amount > left) {
      throw new AppError(ErrorCode.AMOUNT_TOO_HIGH, 'More than is left to refund', { left });
    }
    const refund = {
      _id: new Types.ObjectId(),
      amount: input.amount,
      method: input.method,
      reference: input.reference,
      note: input.note ?? null,
      by: new Types.ObjectId(actor.staffId),
      at: new Date(),
    };
    const amountRefunded = order.amountRefunded + input.amount;
    const pushed = await OrderModel.updateOne(
      { _id: id, amountRefunded: order.amountRefunded },
      { $push: { refunds: refund }, $set: { amountRefunded } },
      { session },
    );
    if (pushed.modifiedCount !== 1) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'The order changed meanwhile');
    }
    if (amountRefunded === order.amountPaid) {
      await movePaymentStatus(id, PaymentStatus.REFUNDED, session);
      await notifyBuyer(order, BuyerTemplate.REFUNDED, 'refunded', session, {
        amount: amountRefunded,
      });
      await PaymentModel.updateMany(
        {
          orderId: id,
          status: PaymentAttemptStatus.SUCCEEDED,
          refundDue: true,
          note: { $in: ORDER_REFUND_NOTES },
        },
        {
          $set: {
            refundDue: false,
            refund: {
              method: input.method,
              reference: input.reference,
              note: input.note ?? null,
              by: refund.by,
              at: refund.at,
            },
          },
        },
        { session },
      );
    }
    await recordAudit(
      {
        actor,
        action: 'order.refund',
        entityType: ORDER_ENTITY,
        entityId: id,
        before: {
          number: order.number,
          paymentStatus: order.paymentStatus,
          amountRefunded: order.amountRefunded,
        },
        after: {
          number: order.number,
          amount: input.amount,
          amountRefunded,
          method: input.method,
          reference: input.reference,
        },
      },
      session,
    );
    return (await OrderModel.findById(id, null, { session }).lean<OrderRecord>())!;
  });
}

/** Attempt notes whose money is part of the order's REFUND_DUE (refunded with the order). */
const ORDER_REFUND_NOTES = ['EXPIRED_NO_STOCK', 'ORDER_CLOSED'];

/**
 * OWNER records giving back money that never counted for the order: a second payment for a paid
 * order, or a payment reported with the wrong amount, currency or reference. Audited.
 */
export async function recordPaymentRefund(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<PaymentRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(PaymentRefundInput, rawInput);
  return withTransaction(async (session) => {
    const payment = await PaymentModel.findById(id, null, { session }).lean<PaymentRecord>();
    if (!payment) throw notFound('Payment');
    if (!payment.refundDue || ORDER_REFUND_NOTES.includes(payment.note ?? '')) {
      // Order money (cancelled or late order) is refunded with recordOrderRefund.
      throw new AppError(ErrorCode.NOTHING_TO_REFUND, 'Nothing to refund on this payment here');
    }
    const refund = {
      method: input.method,
      reference: input.reference,
      note: input.note ?? null,
      by: new Types.ObjectId(actor.staffId),
      at: new Date(),
    };
    const updated = await PaymentModel.findOneAndUpdate(
      { _id: id, refundDue: true },
      { $set: { refundDue: false, refund } },
      { returnDocument: 'after', session },
    ).lean<PaymentRecord>();
    if (!updated) throw new AppError(ErrorCode.NOTHING_TO_REFUND, 'Already refunded');
    await recordAudit(
      {
        actor,
        action: 'payment.refund',
        entityType: 'payment',
        entityId: id,
        before: { refundDue: true, note: payment.note },
        after: {
          refundDue: false,
          amount: payment.reported?.amount ?? payment.amount,
          method: input.method,
          reference: input.reference,
        },
      },
      session,
    );
    return updated;
  });
}
