import { Types, type ClientSession, type PipelineStage } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import {
  keysetAfterFilter,
  toKeysetConnection,
  type Connection,
  type KeysetSort,
  newestFirst,
} from '../../lib/pagination.js';
import { statusesLeadingTo, transitionError } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { ProductStatus } from '../../shared/catalogue.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { zObjectId, zPageArgs } from '../../shared/schemas.js';
import {
  ADJUST_REASONS,
  MAX_RESERVATION_LINES,
  MAX_STOCK_QUANTITY,
  RECEIVE_REASONS,
  RESERVATION_TRANSITIONS,
  ReleaseReason,
  ReservationStatus,
  StockMovementType,
  WRITE_OFF_REASONS,
} from '../../shared/stock.js';
import { actorColumns, recordAudit, SYSTEM_ACTOR, type Actor } from '../audit/service.js';
import {
  ProductModel,
  VARIANT_ENTITY,
  VariantModel,
  type ProductRecord,
  type VariantRecord,
  type VariantView,
} from '../catalogue/model.js';
import { posConnected } from '../../lib/pos-link.js';
import { queuePosCall } from '../pos/calls.js';
import type { PosHoldAnswer } from '../pos/client.js';
import { getSettings } from '../settings/service.js';
import {
  ReservationModel,
  StockMovementModel,
  type ReservationLine,
  type ReservationRecord,
  type StockMovementRecord,
} from './model.js';

// --- levels -----------------------------------------------------------------------------------

/** Rule 4: available = onHand - reserved (never below zero). */
export const availableOf = (v: Pick<VariantRecord, 'onHand' | 'reserved'>): number =>
  Math.max(0, v.onHand - v.reserved);

/** The variant's own low-stock threshold, or the shop-wide one. */
export const thresholdOf = (v: Pick<VariantRecord, 'lowStockThreshold'>, shopDefault: number) =>
  v.lowStockThreshold ?? shopDefault;

/** Staff "low stock": available at or below the threshold (out of stock included). */
export const isLowStock = (v: VariantRecord, shopDefault: number): boolean =>
  availableOf(v) <= thresholdOf(v, shopDefault);

/** Storefront "few left": in stock, but low. The number itself is never shown to buyers. */
export const isFewLeft = (v: VariantRecord, shopDefault: number): boolean =>
  availableOf(v) > 0 && isLowStock(v, shopDefault);

const AVAILABLE = { $subtract: ['$onHand', '$reserved'] };
/** Query condition: at least `quantity` available. */
const availableAtLeast = (quantity: number) => ({ $expr: { $gte: [AVAILABLE, quantity] } });

/** Products with at least one active variant in stock (storefront in-stock filter). */
export async function inStockProductIds(): Promise<Types.ObjectId[]> {
  const ids: unknown[] = await VariantModel.distinct('productId', {
    active: true,
    $expr: { $gt: ['$onHand', '$reserved'] },
  });
  return ids as Types.ObjectId[];
}

// --- input schemas ----------------------------------------------------------------------------

const zQuantity = z.number().int().min(1).max(MAX_STOCK_QUANTITY);
const zNote = z.string().trim().min(1).max(500);

/** The variant, a reason from `reasons`, and a note (which OTHER needs). */
const reasonFields = <const R extends readonly [string, ...string[]]>(reasons: R) => ({
  variantId: zObjectId,
  reason: z.enum(reasons),
  note: zNote.nullish(),
});
const needsNote = (v: { reason: string; note?: string | null }) =>
  v.reason !== 'OTHER' || Boolean(v.note);
const NOTE_RULE = { path: ['note'], message: 'is required when the reason is OTHER' };

const ReceiveInput = z
  .object({ ...reasonFields(RECEIVE_REASONS), quantity: zQuantity })
  .strict()
  .refine(needsNote, NOTE_RULE);
const WriteOffInput = z
  .object({ ...reasonFields(WRITE_OFF_REASONS), quantity: zQuantity })
  .strict()
  .refine(needsNote, NOTE_RULE);
const AdjustInput = z
  .object({
    ...reasonFields(ADJUST_REASONS),
    countedOnHand: z.number().int().min(0).max(1_000_000),
  })
  .strict()
  .refine(needsNote, NOTE_RULE);

const ReserveInput = z
  .object({
    lines: z
      .array(
        z
          .object({
            variantId: z.union([z.instanceof(Types.ObjectId), zObjectId]),
            quantity: zQuantity,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_RESERVATION_LINES),
    /** Defaults to the shop's hold time. */
    holdMinutes: z
      .number()
      .int()
      .min(1)
      .max(24 * 60)
      .optional(),
    reference: z.string().trim().min(1).max(100).nullish(),
    /**
     * POS mode: the POS hold already taken for these lines (withPosHold, outside the transaction).
     * Required when a line sells POS stock; its lines must be exactly the POS lines of this one.
     */
    posHold: z.custom<PosHoldAnswer>((v) => typeof v === 'object' && v !== null).nullish(),
  })
  .strict();
export type ReserveInput = z.input<typeof ReserveInput>;

// --- helpers ----------------------------------------------------------------------------------

interface MovementExtras {
  reason?: string | null;
  note?: string | null;
  reservationId?: Types.ObjectId | null;
  reference?: string | null;
}

/** Writes the movement for a change already applied to `after` (rule 5). */
async function recordMovement(
  type: StockMovementType,
  after: VariantRecord,
  change: { onHand: number; reserved: number },
  actor: Actor,
  extras: MovementExtras,
  session: ClientSession,
): Promise<void> {
  const { requestId, ...who } = actorColumns(actor);
  await StockMovementModel.create(
    [
      {
        type,
        variantId: after._id,
        productId: after.productId,
        sku: after.sku,
        onHandChange: change.onHand,
        reservedChange: change.reserved,
        onHandAfter: after.onHand,
        reservedAfter: after.reserved,
        reason: extras.reason ?? null,
        note: extras.note ?? null,
        reservationId: extras.reservationId ?? null,
        reference: extras.reference ?? null,
        ...who,
        requestId,
      },
    ],
    { session },
  );
  const availableChange = change.onHand - change.reserved;
  if (availableChange < 0) {
    for (const handler of availableDroppedHandlers) {
      await handler(after, availableOf(after) - availableChange, session);
    }
  }
}

/**
 * Called inside the transaction of every stock change that lowers what is available (reserve,
 * write-off, a lower count), with what was available before. Registered by the notifications module
 * (low-stock alerts), so stock does not depend on it.
 */
export type AvailableDroppedHandler = (
  variant: VariantRecord,
  availableBefore: number,
  session: ClientSession,
) => Promise<void>;
const availableDroppedHandlers: AvailableDroppedHandler[] = [];
export function onAvailableDropped(handler: AvailableDroppedHandler): void {
  if (!availableDroppedHandlers.includes(handler)) availableDroppedHandlers.push(handler);
}

/** Applies an atomic conditional update to one variant; null if the condition did not hold. */
function updateVariantIf(
  id: Types.ObjectId,
  condition: Record<string, unknown>,
  update: Record<string, unknown>,
  session: ClientSession,
): Promise<VariantRecord | null> {
  return VariantModel.findOneAndUpdate({ _id: id, ...condition }, update, {
    returnDocument: 'after',
    session,
  }).lean<VariantRecord>();
}

async function viewOf(variant: VariantRecord, session: ClientSession): Promise<VariantView> {
  const product = await ProductModel.findById(variant.productId, null, {
    session,
  }).lean<ProductRecord>();
  // Products are never deleted, so this only fails if the data was changed by hand.
  if (!product) throw new Error(`Product ${variant.productId.toString()} of a variant is missing`);
  return { variant, product };
}

/** Audit entry for a staff stock change (rule 13). */
async function auditStaffChange(
  actor: Actor,
  action: string,
  variant: VariantRecord,
  onHandBefore: number,
  details: { reason: string; note?: string | null },
  session: ClientSession,
): Promise<void> {
  await recordAudit(
    {
      actor,
      action,
      entityType: VARIANT_ENTITY,
      entityId: variant._id,
      before: { onHand: onHandBefore },
      after: { onHand: variant.onHand, reason: details.reason, note: details.note ?? null },
    },
    session,
  );
}

/** A variant selling POS stock is counted in the POS only: received, counted and written off there. */
function refusePosStock(variant: Pick<VariantRecord, 'posVariantId'> | null): void {
  if (variant?.posVariantId) {
    throw new AppError(
      ErrorCode.POS_MANAGED,
      'This stock is counted in the POS: receive, count or write it off there',
    );
  }
}

async function refusePosVariant(id: Types.ObjectId, session: ClientSession): Promise<void> {
  refusePosStock(
    await VariantModel.findById(id, { posVariantId: 1 }, { session }).lean<
      Pick<VariantRecord, 'posVariantId'>
    >(),
  );
}

// --- POS stock (the sync) ---------------------------------------------------------------------

/**
 * Copies the POS's stock of one POS variant onto every variant here that sells it (a plain shirt and
 * the designs printed on it), when the numbers are newer than the ones copied before (the POS's
 * stockVersion), so an old answer arriving late never overwrites a newer one. In POS mode the POS's
 * reserved already counts this shop's holds. Each change is a POS_SYNC movement (rule 5). Returns how
 * many variants changed.
 */
export async function applyPosNumbers(
  pos: { id: string; onHand: number; reserved: number; stockVersion: number },
  session: ClientSession,
): Promise<number> {
  const older = {
    posVariantId: pos.id,
    $or: [{ posStockVersion: null }, { posStockVersion: { $lt: pos.stockVersion } }],
  };
  const stale = await VariantModel.find(older, null, { session }).lean<VariantRecord[]>();
  let changed = 0;
  for (const before of stale) {
    const after = await VariantModel.findOneAndUpdate(
      { _id: before._id, ...older },
      {
        $set: {
          onHand: pos.onHand,
          // The POS never holds more than it has; kept true here whatever arrives.
          reserved: Math.min(pos.reserved, pos.onHand),
          posStockVersion: pos.stockVersion,
        },
      },
      { returnDocument: 'after', session },
    ).lean<VariantRecord>();
    if (!after) continue; // a newer answer was applied meanwhile
    const change = {
      onHand: after.onHand - before.onHand,
      reserved: after.reserved - before.reserved,
    };
    if (change.onHand === 0 && change.reserved === 0) continue;
    changed++;
    await recordMovement(
      StockMovementType.POS_SYNC,
      after,
      change,
      SYSTEM_ACTOR,
      { reason: 'POS' },
      session,
    );
  }
  return changed;
}

// --- staff changes (OWNER, MANAGER) -----------------------------------------------------------

/** Adds stock to the shelf. Audited and recorded as a RECEIVE movement. */
export function receiveStock(actor: Actor, rawInput: unknown): Promise<VariantView> {
  return withTransaction((session) => receiveStockIn(actor, rawInput, session));
}

/** receiveStock inside the caller's transaction (e.g. returned shirts restocked with their order). */
export async function receiveStockIn(
  actor: Actor,
  rawInput: unknown,
  session: ClientSession,
): Promise<VariantView> {
  const input = parseInput(ReceiveInput, rawInput);
  const id = new Types.ObjectId(input.variantId);
  await refusePosVariant(id, session);
  const after = await updateVariantIf(id, {}, { $inc: { onHand: input.quantity } }, session);
  if (!after) throw notFound('Variant');
  await recordMovement(
    StockMovementType.RECEIVE,
    after,
    { onHand: input.quantity, reserved: 0 },
    actor,
    input,
    session,
  );
  await auditStaffChange(
    actor,
    'stock.receive',
    after,
    after.onHand - input.quantity,
    input,
    session,
  );
  return viewOf(after, session);
}

/**
 * Sets on hand to the number counted; the difference is recorded as an ADJUST movement. Refused
 * (STOCK_BELOW_RESERVED) below what is reserved for orders. A count equal to the stored number
 * changes nothing and records nothing.
 */
export async function adjustStock(actor: Actor, rawInput: unknown): Promise<VariantView> {
  const input = parseInput(AdjustInput, rawInput);
  const id = new Types.ObjectId(input.variantId);
  const counted = input.countedOnHand;
  return withTransaction(async (session) => {
    const before = await VariantModel.findById(id, null, { session }).lean<VariantRecord>();
    if (!before) throw notFound('Variant');
    refusePosStock(before);
    if (counted === before.onHand) return viewOf(before, session);
    const after = await updateVariantIf(
      id,
      { reserved: { $lte: counted } },
      { $set: { onHand: counted } },
      session,
    );
    if (!after) {
      throw new AppError(
        ErrorCode.STOCK_BELOW_RESERVED,
        'On hand cannot be less than what is reserved for orders',
        { reserved: before.reserved },
      );
    }
    await recordMovement(
      StockMovementType.ADJUST,
      after,
      { onHand: counted - before.onHand, reserved: 0 },
      actor,
      input,
      session,
    );
    await auditStaffChange(actor, 'stock.adjust', after, before.onHand, input, session);
    return viewOf(after, session);
  });
}

/** Takes stock off the shelf for good (damaged, lost...). Only from what is available. */
export async function writeOffStock(actor: Actor, rawInput: unknown): Promise<VariantView> {
  const input = parseInput(WriteOffInput, rawInput);
  const id = new Types.ObjectId(input.variantId);
  return withTransaction(async (session) => {
    await refusePosVariant(id, session);
    const after = await updateVariantIf(
      id,
      availableAtLeast(input.quantity),
      { $inc: { onHand: -input.quantity } },
      session,
    );
    if (!after) {
      const current = await VariantModel.findById(id, null, { session }).lean<VariantRecord>();
      if (!current) throw notFound('Variant');
      throw new AppError(
        ErrorCode.STOCK_BELOW_RESERVED,
        'Only available stock can be written off, not stock reserved for orders',
        { reserved: current.reserved, available: availableOf(current) },
      );
    }
    await recordMovement(
      StockMovementType.WRITE_OFF,
      after,
      { onHand: -input.quantity, reserved: 0 },
      actor,
      input,
      session,
    );
    await auditStaffChange(
      actor,
      'stock.write_off',
      after,
      after.onHand + input.quantity,
      input,
      session,
    );
    return viewOf(after, session);
  });
}

// --- reservations (called by checkout, payments and order processing) ------------------------
//
// These run inside the caller's transaction (`session` is required) so the order and its stock
// change together. A thrown error aborts the whole transaction, so nothing is left half-reserved.

/**
 * Holds stock for every line, or for none: one line short throws OUT_OF_STOCK (details.variantId)
 * and the caller's transaction rolls back. Each line is one conditional atomic update
 * (`onHand - reserved >= quantity`), so parallel buyers can never take more than there is.
 * Lines for the same variant are added together. Inactive variants cannot be reserved.
 */
export async function reserveStock(
  rawInput: ReserveInput,
  session: ClientSession,
  actor: Actor = SYSTEM_ACTOR,
): Promise<ReservationRecord> {
  const input = parseInput(ReserveInput, rawInput);
  const quantities = new Map<string, number>();
  for (const line of input.lines) {
    const key = line.variantId.toString();
    quantities.set(key, (quantities.get(key) ?? 0) + line.quantity);
  }
  const holdMinutes = input.holdMinutes ?? (await getSettings(session)).holdMinutes;
  const reservationId = new Types.ObjectId();
  const reference = input.reference ?? null;

  const lines: ReservationLine[] = [];
  const posLines = new Map<string, number>();
  for (const [key, quantity] of [...quantities].sort(([a], [b]) => a.localeCompare(b))) {
    const id = new Types.ObjectId(key);
    const pos = posConnected()
      ? await VariantModel.findById(
          id,
          { posSku: 1, active: 1, productId: 1, sku: 1 },
          { session },
        ).lean<Pick<VariantRecord, 'posSku' | 'active' | 'productId' | 'sku'>>()
      : null;
    if (pos?.posSku) {
      // Held in the POS (the hold is checked below); this shop's numbers are the POS's.
      if (!pos.active)
        throw new AppError(ErrorCode.OUT_OF_STOCK, 'Not enough stock', { variantId: key });
      posLines.set(pos.posSku, (posLines.get(pos.posSku) ?? 0) + quantity);
      lines.push({
        variantId: id,
        productId: pos.productId,
        sku: pos.sku,
        quantity,
        posSku: pos.posSku,
      });
      continue;
    }
    const after = await updateVariantIf(
      id,
      { active: true, ...availableAtLeast(quantity) },
      { $inc: { reserved: quantity } },
      session,
    );
    if (!after) {
      if (!(await VariantModel.exists({ _id: id }).session(session))) throw notFound('Variant');
      throw new AppError(ErrorCode.OUT_OF_STOCK, 'Not enough stock', { variantId: key });
    }
    await recordMovement(
      StockMovementType.RESERVE,
      after,
      { onHand: 0, reserved: quantity },
      actor,
      { reservationId, reference },
      session,
    );
    lines.push({ variantId: id, productId: after.productId, sku: after.sku, quantity });
  }

  const posHold = posLines.size ? checkPosHold(input.posHold ?? null, posLines) : null;
  if (posHold) {
    for (const stock of posHold.variants) await applyPosNumbers(stock, session);
  }
  const [created] = await ReservationModel.create(
    [
      {
        _id: reservationId,
        status: ReservationStatus.HELD,
        lines,
        expiresAt: new Date(Date.now() + holdMinutes * 60_000),
        reference,
        posRequestId: posHold?.requestId ?? null,
      },
    ],
    { session },
  );
  return created!.toObject<ReservationRecord>();
}

/**
 * The POS hold must hold exactly the POS lines of the reservation (the cart could change between the
 * hold, taken before the transaction, and the transaction): otherwise the checkout is tried again.
 */
function checkPosHold(hold: PosHoldAnswer | null, wanted: Map<string, number>): PosHoldAnswer {
  if (!hold) {
    throw new Error('Stock from the POS is reserved with its POS hold (withPosHold) only');
  }
  const held = new Map<string, number>();
  for (const l of hold.lines) held.set(l.sku, (held.get(l.sku) ?? 0) + l.quantity);
  const same = held.size === wanted.size && [...wanted].every(([sku, q]) => held.get(sku) === q);
  if (!same || (hold.status !== 'HELD' && hold.status !== 'CONFIRMED')) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'The order changed during checkout: try again');
  }
  return hold;
}

/** The POS step of a reservation held in the POS, queued in the same transaction. */
async function queuePosStep(
  reservation: ReservationRecord,
  op: 'CONFIRM' | 'SELL' | 'RELEASE',
  session: ClientSession,
): Promise<void> {
  if (!reservation.posRequestId) return;
  await queuePosCall(
    { requestId: reservation.posRequestId, op, reference: reservation.reference ?? '' },
    session,
  );
}

/** Statuses that may move to `to` (rule 9). */
const fromStatuses = (to: ReservationStatus) => statusesLeadingTo(RESERVATION_TRANSITIONS, to);

/** One atomic status change; refused with INVALID_STATUS_TRANSITION if it is not allowed. */
async function moveReservation(
  rawId: unknown,
  to: ReservationStatus,
  set: Record<string, unknown>,
  session: ClientSession,
): Promise<ReservationRecord> {
  const id = toObjectId(rawId, 'reservationId');
  const moved = await ReservationModel.findOneAndUpdate(
    { _id: id, status: { $in: fromStatuses(to) } },
    { $set: { status: to, ...set } },
    { returnDocument: 'after', session },
  ).lean<ReservationRecord>();
  if (moved) return moved;
  const current = await ReservationModel.findById(id, { status: 1 }, { session }).lean<
    Pick<ReservationRecord, 'status'>
  >();
  if (!current) throw notFound('Reservation');
  throw transitionError('reservation', current.status, to);
}

/** Applies `update` to every line's variant; the condition always holds unless data was edited by hand. */
/**
 * The lines of `reservation` whose stock is the POS's (by variant id): this shop never changes those
 * numbers itself while the POS is connected, they are copies. That includes a line of an order held
 * here before the POS link: the POS never held it, so there is nothing to give back there either.
 */
async function posLinesOf(
  reservation: ReservationRecord,
  session: ClientSession,
): Promise<Set<string>> {
  if (!posConnected()) return new Set();
  const ids = reservation.lines.filter((l) => !l.posSku).map((l) => l.variantId);
  const linked = ids.length
    ? await VariantModel.find(
        { _id: { $in: ids }, posSku: { $ne: null } },
        { _id: 1 },
        { session },
      ).lean<Pick<VariantRecord, '_id'>[]>()
    : [];
  const pos = new Set([
    ...reservation.lines.filter((l) => l.posSku).map((l) => l.variantId.toHexString()),
    ...linked.map((v) => v._id.toHexString()),
  ]);
  if (linked.length && !reservation.posRequestId) {
    logger.warn(
      { reservationId: reservation._id.toHexString() },
      'A hold from before the POS link: its POS shirts are left to the POS numbers',
    );
  }
  return pos;
}

async function applyToLines(
  reservation: ReservationRecord,
  type: StockMovementType,
  change: (quantity: number) => { onHand: number; reserved: number },
  actor: Actor,
  reason: string | null,
  session: ClientSession,
): Promise<void> {
  const posLines = await posLinesOf(reservation, session);
  for (const line of reservation.lines) {
    // A line held in the POS moves there; its numbers come back with the POS's answer.
    if (posLines.has(line.variantId.toHexString())) continue;
    const { onHand, reserved } = change(line.quantity);
    const after = await updateVariantIf(
      line.variantId,
      { onHand: { $gte: -onHand }, reserved: { $gte: -reserved } },
      { $inc: { onHand, reserved } },
      session,
    );
    if (!after) {
      throw new Error(
        `Stock of ${line.sku} is lower than reservation ${reservation._id.toHexString()} holds`,
      );
    }
    await recordMovement(
      type,
      after,
      { onHand, reserved },
      actor,
      { reason, reservationId: reservation._id, reference: reservation.reference },
      session,
    );
  }
}

/**
 * HELD to CONFIRMED (order paid or phone confirmed): the hold no longer expires. Stock does not
 * change, so no movement. A HELD reservation past its expiry that the job has not released yet can
 * still be confirmed: its stock is still set aside.
 */
export async function confirmReservation(
  rawId: unknown,
  session: ClientSession,
): Promise<ReservationRecord> {
  const confirmed = await moveReservation(
    rawId,
    ReservationStatus.CONFIRMED,
    { expiresAt: null, confirmedAt: new Date() },
    session,
  );
  await queuePosStep(confirmed, 'CONFIRM', session);
  return confirmed;
}

/** CONFIRMED to COMMITTED: the stock left the shelf (on hand and reserved both go down). */
export async function commitReservation(
  rawId: unknown,
  session: ClientSession,
  actor: Actor = SYSTEM_ACTOR,
): Promise<ReservationRecord> {
  const reservation = await moveReservation(
    rawId,
    ReservationStatus.COMMITTED,
    { committedAt: new Date() },
    session,
  );
  await applyToLines(
    reservation,
    StockMovementType.COMMIT,
    (q) => ({ onHand: -q, reserved: -q }),
    actor,
    null,
    session,
  );
  await queuePosStep(reservation, 'SELL', session);
  return reservation;
}

const releaseSet = (reason: string) => ({
  expiresAt: null,
  releasedAt: new Date(),
  releaseReason: reason,
});

/** HELD or CONFIRMED to RELEASED: the stock is available again. */
export async function releaseReservation(
  rawId: unknown,
  reason: ReleaseReason,
  session: ClientSession,
  actor: Actor = SYSTEM_ACTOR,
): Promise<ReservationRecord> {
  const reservation = await moveReservation(
    rawId,
    ReservationStatus.RELEASED,
    releaseSet(reason),
    session,
  );
  await applyToLines(
    reservation,
    StockMovementType.RELEASE,
    (q) => ({ onHand: 0, reserved: -q }),
    actor,
    reason,
    session,
  );
  await queuePosStep(reservation, 'RELEASE', session);
  return reservation;
}

/**
 * Called inside the transaction that releases an expired hold, so whatever the hold belonged to
 * (an order) expires together with it, or not at all. Registered by the owning module (orders), so
 * stock does not depend on it.
 */
export type HoldExpiredHandler = (
  reservation: ReservationRecord,
  session: ClientSession,
) => Promise<void>;
const holdExpiredHandlers: HoldExpiredHandler[] = [];
export function onHoldExpired(handler: HoldExpiredHandler): void {
  if (!holdExpiredHandlers.includes(handler)) holdExpiredHandlers.push(handler);
}

/**
 * Expiry job: releases HELD reservations past their expiry. Safe when several servers run it at
 * once: each reservation is claimed with one atomic HELD-to-RELEASED change in the same
 * transaction as giving its stock back, so only one run can release it. Returns the counts.
 */
export async function releaseExpiredHolds(
  now = new Date(),
  batchSize = 100,
): Promise<{ released: number; failed: number }> {
  const due = await ReservationModel.find(
    { status: ReservationStatus.HELD, expiresAt: { $lte: now } },
    { _id: 1 },
  )
    .sort({ expiresAt: 1 })
    .limit(batchSize)
    .lean<{ _id: Types.ObjectId }[]>();

  let released = 0;
  let failed = 0;
  for (const { _id } of due) {
    try {
      const done = await withTransaction(async (session) => {
        const claimed = await ReservationModel.findOneAndUpdate(
          { _id, status: ReservationStatus.HELD, expiresAt: { $lte: now } },
          { $set: { status: ReservationStatus.RELEASED, ...releaseSet(ReleaseReason.EXPIRED) } },
          { returnDocument: 'after', session },
        ).lean<ReservationRecord>();
        if (!claimed) return false; // confirmed or released meanwhile, maybe by another server
        await applyToLines(
          claimed,
          StockMovementType.RELEASE,
          (q) => ({ onHand: 0, reserved: -q }),
          SYSTEM_ACTOR,
          ReleaseReason.EXPIRED,
          session,
        );
        await queuePosStep(claimed, 'RELEASE', session);
        for (const handler of holdExpiredHandlers) await handler(claimed, session);
        return true;
      });
      if (done) released++;
    } catch (err) {
      // One broken reservation must not stop the others; it is retried on the next run.
      failed++;
      logger.error({ err, reservationId: _id.toHexString() }, 'releasing an expired hold failed');
    }
  }
  return { released, failed };
}

export async function getReservation(rawId: unknown): Promise<ReservationRecord | null> {
  return ReservationModel.findById(toObjectId(rawId, 'reservationId')).lean<ReservationRecord>();
}

// --- staff reads ------------------------------------------------------------------------------

const MovementArgs = zPageArgs
  .extend({ variantId: zObjectId.nullish(), productId: zObjectId.nullish() })
  .strict();

/** Movement history, newest first; for one variant, one product, or everything. */
export async function listMovements(rawArgs: unknown): Promise<Connection<StockMovementRecord>> {
  const args = parseInput(MovementArgs, rawArgs);
  const filter: Record<string, unknown> = {};
  if (args.variantId) filter.variantId = new Types.ObjectId(args.variantId);
  if (args.productId) filter.productId = new Types.ObjectId(args.productId);
  return newestFirst(StockMovementModel, filter, args);
}

const LOW_STOCK_SORT: KeysetSort = { field: 'available', direction: 1 };
const LOW_STOCK_KEY = 'LOW_STOCK';

type LowStockRow = VariantRecord & { available: number; product: ProductRecord };

/**
 * Active variants of products that are not archived, with available at or below their threshold
 * (the variant's own, or the shop's). Least available first, cursor pagination.
 */
export async function listLowStock(rawArgs: unknown): Promise<Connection<VariantView>> {
  const args = parseInput(zPageArgs.strict(), rawArgs);
  const pipeline: PipelineStage[] = [
    ...(await lowStockStages()),
    { $match: keysetAfterFilter(LOW_STOCK_SORT, LOW_STOCK_KEY, args.after) },
    { $sort: { available: 1, _id: 1 } },
    { $limit: args.first + 1 },
  ];
  const rows = await VariantModel.aggregate<LowStockRow>(pipeline);
  const page = toKeysetConnection(rows, args.first, LOW_STOCK_KEY, (r) => r.available);
  return {
    pageInfo: page.pageInfo,
    edges: page.edges.map(({ cursor, node: { available: _a, product, ...variant } }) => ({
      cursor,
      node: { variant, product },
    })),
  };
}

/** How many variants are in the low-stock list. */
export async function countLowStock(): Promise<number> {
  const [row] = await VariantModel.aggregate<{ n: number }>([
    ...(await lowStockStages()),
    { $count: 'n' },
  ]);
  return row?.n ?? 0;
}

/** The low-stock list's filter: active variants of products not archived, at or under threshold. */
async function lowStockStages(): Promise<PipelineStage[]> {
  const shopDefault = (await getSettings()).lowStockThreshold;
  return [
    { $match: { active: true } },
    { $addFields: { available: { $max: [0, AVAILABLE] } } },
    {
      $match: {
        $expr: { $lte: ['$available', { $ifNull: ['$lowStockThreshold', shopDefault] }] },
      },
    },
    {
      $lookup: {
        from: ProductModel.collection.name,
        localField: 'productId',
        foreignField: '_id',
        as: 'product',
      },
    },
    { $unwind: '$product' },
    { $match: { 'product.status': { $ne: ProductStatus.ARCHIVED } } },
  ];
}
