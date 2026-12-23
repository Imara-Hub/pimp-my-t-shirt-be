import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { RequestMeta } from '../../graphql/context.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { normalizeCode, randomCode } from '../../lib/codes.js';
import { logger } from '../../lib/logger.js';
import { isDuplicateKeyError } from '../../lib/mongo-errors.js';
import { afterCursorFilter, toConnection, type Connection } from '../../lib/pagination.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { assertTransition, statusesLeadingTo } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { ProductStatus } from '../../shared/catalogue.js';
import { ErrorCode } from '../../shared/error-codes.js';
import {
  LIVE_CODE_LENGTH,
  LIVE_LIMIT_WINDOW_SECONDS,
  LIVE_SESSION_TRANSITIONS,
  LIVE_VISITS_PER_IP,
  LiveSessionStatus,
  MAX_LIVE_PRODUCTS,
} from '../../shared/live.js';
import { OrderStatus } from '../../shared/orders.js';
import { zLocalizedText, zMoneyTzs, zObjectId, zPageArgs } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit, SYSTEM_ACTOR, type Actor } from '../audit/service.js';
import { ProductModel, type ProductRecord } from '../catalogue/model.js';
import { publicProductsByIds } from '../catalogue/service.js';
import { onOrderMoved } from '../orders/hooks.js';
import { OrderModel, type OrderRecord } from '../orders/model.js';
import {
  LiveBuyerModel,
  LiveProductModel,
  LiveSessionModel,
  type LiveProductRecord,
  type LiveSessionRecord,
} from './model.js';

type StaffActor = Extract<Actor, { type: 'STAFF' }>;
const ENTITY = 'live_session';

export const liveLimits = {
  visitsByIp: new AttemptLimiter(
    'live_visit_ip',
    LIVE_VISITS_PER_IP,
    LIVE_LIMIT_WINDOW_SECONDS,
    'Too many requests. Try again later.',
  ),
};

/** LIVE and its end time (if any) not passed: only then do live prices apply (rule 2). */
export const isLiveNow = (s: LiveSessionRecord, now = new Date()): boolean =>
  s.status === LiveSessionStatus.LIVE && (s.endsAt === null || s.endsAt > now);

/** Mongo filter for the same rule, for conditional writes. */
const liveNowFilter = (now: Date) => ({
  status: LiveSessionStatus.LIVE,
  $or: [{ endsAt: null }, { endsAt: { $gt: now } }],
});

/** Units still sellable at the live price; null = no live limit. */
export const liveLeft = (p: LiveProductRecord): number | null =>
  p.quantityLimit === null ? null : Math.max(0, p.quantityLimit - p.sold);

// --- staff: create and change -------------------------------------------------------------------

const ProductInput = z
  .object({
    productId: zObjectId,
    livePrice: zMoneyTzs.min(1),
    quantityLimit: z.number().int().min(0).max(100_000).nullish(),
    maxPerBuyer: z.number().int().min(1).max(1000).nullish(),
  })
  .strict();

const zProducts = z
  .array(ProductInput)
  .min(1)
  .max(MAX_LIVE_PRODUCTS)
  .refine((ps) => new Set(ps.map((p) => p.productId)).size === ps.length, {
    message: 'lists a product twice',
  });

const SessionFields = {
  title: zLocalizedText(120),
  startsAt: z.coerce.date().nullish(),
  endsAt: z.coerce.date().nullish(),
  payOnDeliveryEnabled: z.boolean().optional(),
  discountsAllowed: z.boolean().optional(),
  products: zProducts,
};

const CreateInput = z.object(SessionFields).strict();
const UpdateInput = z
  .object({
    title: SessionFields.title.optional(),
    startsAt: SessionFields.startsAt,
    endsAt: SessionFields.endsAt,
    payOnDeliveryEnabled: SessionFields.payOnDeliveryEnabled,
    discountsAllowed: SessionFields.discountsAllowed,
    products: zProducts.optional(),
  })
  .strict();

const badInput = (fields: Record<string, string>) =>
  new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', { fields });

function checkTimes(startsAt: Date | null, endsAt: Date | null): void {
  if (startsAt && endsAt && endsAt <= startsAt)
    throw badInput({ endsAt: 'must be after startsAt' });
}

/** Every product exists and is not archived. */
async function checkProducts(ids: string[], session: ClientSession): Promise<void> {
  const found = await ProductModel.find(
    {
      _id: { $in: ids.map((id) => new Types.ObjectId(id)) },
      status: { $ne: ProductStatus.ARCHIVED },
    },
    { _id: 1 },
    { session },
  ).lean();
  if (found.length !== ids.length) throw notFound('Product');
}

/** Sets the session's products: listed ones active (sold kept), every other one inactive. */
async function writeProducts(
  sessionId: Types.ObjectId,
  products: z.output<typeof ProductInput>[],
  session: ClientSession,
): Promise<void> {
  await checkProducts(
    products.map((p) => p.productId),
    session,
  );
  const ids = products.map((p) => new Types.ObjectId(p.productId));
  await LiveProductModel.updateMany(
    { sessionId, productId: { $nin: ids } },
    { $set: { active: false } },
    { session },
  );
  for (const [position, p] of products.entries()) {
    await LiveProductModel.updateOne(
      { sessionId, productId: new Types.ObjectId(p.productId) },
      {
        $set: {
          livePrice: p.livePrice,
          quantityLimit: p.quantityLimit ?? null,
          maxPerBuyer: p.maxPerBuyer ?? null,
          active: true,
          position,
        },
        $setOnInsert: { sold: 0 },
      },
      { upsert: true, session },
    );
  }
}

/**
 * Writes every product of a session, in the caller's transaction: a checkout taking live units at
 * the same time conflicts with it and retries with the new state (see LiveProductRecord.closed).
 */
async function touchLiveProducts(
  sessionId: Types.ObjectId,
  session: ClientSession,
  set: { closed?: boolean } = {},
): Promise<void> {
  await LiveProductModel.updateMany(
    { sessionId },
    { $set: { sessionChangedAt: new Date(), ...set } },
    { session },
  );
}

export function liveProductsOf(
  sessionId: Types.ObjectId,
  session?: ClientSession,
): Promise<LiveProductRecord[]> {
  return LiveProductModel.find({ sessionId, active: true }, null, session ? { session } : {})
    .sort({ position: 1 })
    .lean<LiveProductRecord[]>();
}

async function snapshot(s: LiveSessionRecord, session: ClientSession) {
  const products = await liveProductsOf(s._id, session);
  return auditSnapshot({
    title: s.title,
    status: s.status,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    payOnDeliveryEnabled: s.payOnDeliveryEnabled,
    discountsAllowed: s.discountsAllowed ?? false,
    products: products.map((p) => ({
      productId: p.productId,
      livePrice: p.livePrice,
      quantityLimit: p.quantityLimit,
      maxPerBuyer: p.maxPerBuyer,
    })),
  });
}

async function audit(
  actor: Actor,
  action: string,
  before: Record<string, unknown> | null,
  after: LiveSessionRecord,
  session: ClientSession,
) {
  await recordAudit(
    {
      actor,
      action,
      entityType: ENTITY,
      entityId: after._id,
      before,
      after: await snapshot(after, session),
    },
    session,
  );
}

async function sessionIn(id: Types.ObjectId, session?: ClientSession): Promise<LiveSessionRecord> {
  const s = await LiveSessionModel.findById(
    id,
    null,
    session ? { session } : {},
  ).lean<LiveSessionRecord>();
  if (!s) throw notFound('Live session');
  return s;
}

/** A new DRAFT session with its own short code (prices are audited, rule 13). */
export async function createLiveSession(
  actor: StaffActor,
  rawInput: unknown,
): Promise<LiveSessionRecord> {
  const input = parseInput(CreateInput, rawInput);
  checkTimes(input.startsAt ?? null, input.endsAt ?? null);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await withTransaction(async (session) => {
        const [doc] = await LiveSessionModel.create(
          [
            {
              code: randomCode(LIVE_CODE_LENGTH),
              title: input.title,
              status: LiveSessionStatus.DRAFT,
              startsAt: input.startsAt ?? null,
              endsAt: input.endsAt ?? null,
              payOnDeliveryEnabled: input.payOnDeliveryEnabled ?? true,
              discountsAllowed: input.discountsAllowed ?? false,
              createdBy: new Types.ObjectId(actor.staffId),
            },
          ],
          { session },
        );
        await writeProducts(doc!._id, input.products, session);
        const created = await sessionIn(doc!._id, session);
        await audit(actor, 'live.create', null, created, session);
        return created;
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err; // the rare code clash: try another code
    }
  }
  throw new Error('Could not make a unique live code');
}

/**
 * Changes a session, also while LIVE (products, live price, limits; the new values apply to the next
 * checkout, never to orders already placed). An ENDED session cannot change.
 */
export async function updateLiveSession(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<LiveSessionRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateInput, rawInput);
  return withTransaction(async (session) => {
    const before = await sessionIn(id, session);
    if (before.status === LiveSessionStatus.ENDED) {
      throw new AppError(ErrorCode.LIVE_ENDED, 'This live session has ended');
    }
    const startsAt = input.startsAt === undefined ? before.startsAt : input.startsAt;
    const endsAt = input.endsAt === undefined ? before.endsAt : input.endsAt;
    checkTimes(startsAt, endsAt);
    if (before.status === LiveSessionStatus.SCHEDULED && !startsAt) {
      throw badInput({ startsAt: 'is required for a scheduled session' });
    }
    const beforeSnapshot = await snapshot(before, session);
    // Conditional on the status read: a session ending meanwhile is not changed.
    const result = await LiveSessionModel.updateOne(
      { _id: id, status: before.status },
      {
        $set: {
          ...(input.title ? { title: input.title } : {}),
          startsAt,
          endsAt,
          ...(input.payOnDeliveryEnabled === undefined
            ? {}
            : { payOnDeliveryEnabled: input.payOnDeliveryEnabled }),
          ...(input.discountsAllowed === undefined
            ? {}
            : { discountsAllowed: input.discountsAllowed }),
        },
      },
      { session },
    );
    if (result.matchedCount === 0) {
      throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'The session changed meanwhile');
    }
    if (input.products) await writeProducts(id, input.products, session);
    // A checkout that read the old session must not commit next to this change.
    if (before.status === LiveSessionStatus.LIVE) await touchLiveProducts(id, session);
    const after = await sessionIn(id, session);
    await audit(actor, 'live.update', beforeSnapshot, after, session);
    return after;
  });
}

/** Products ready to sell: published, in an active category. */
async function checkSellable(sessionId: Types.ObjectId, session: ClientSession): Promise<void> {
  const products = await liveProductsOf(sessionId, session);
  if (products.length === 0) {
    throw new AppError(ErrorCode.LIVE_NOT_READY, 'The session has no products', {
      why: 'NO_PRODUCTS',
    });
  }
  const visible = await publicProductsByIds(
    products.map((p) => p.productId),
    session,
  );
  if (visible.size !== products.length) {
    throw new AppError(ErrorCode.LIVE_NOT_READY, 'Every product must be published', {
      why: 'PRODUCT_NOT_PUBLISHED',
    });
  }
}

const alreadyRunning = () =>
  new AppError(ErrorCode.LIVE_ALREADY_RUNNING, 'Another live session is running. End it first.');

/** One status change through LIVE_SESSION_TRANSITIONS (rule 9). Only one session is LIVE at a time. */
async function moveSession(
  actor: Actor,
  id: Types.ObjectId,
  to: LiveSessionStatus,
  session: ClientSession,
): Promise<LiveSessionRecord> {
  const before = await sessionIn(id, session);
  assertTransition(LIVE_SESSION_TRANSITIONS, 'live session', before.status, to);
  const now = new Date();
  if (to === LiveSessionStatus.SCHEDULED && !(before.startsAt && before.startsAt > now)) {
    throw badInput({ startsAt: 'must be set in the future to schedule' });
  }
  if (to === LiveSessionStatus.LIVE) {
    await checkSellable(id, session);
    if (before.endsAt && before.endsAt <= now) throw badInput({ endsAt: 'has already passed' });
    if (await LiveSessionModel.exists({ status: LiveSessionStatus.LIVE }).session(session)) {
      throw alreadyRunning();
    }
  }
  const set: Record<string, unknown> = { status: to };
  if (to === LiveSessionStatus.LIVE) set.startedAt = now;
  if (to === LiveSessionStatus.ENDED) set.endedAt = now;
  const moved = await LiveSessionModel.findOneAndUpdate(
    { _id: id, status: { $in: statusesLeadingTo(LIVE_SESSION_TRANSITIONS, to) } },
    { $set: set },
    { returnDocument: 'after', session },
  ).lean<LiveSessionRecord>();
  if (!moved)
    throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'The session changed meanwhile');
  if (to === LiveSessionStatus.LIVE) await touchLiveProducts(id, session, { closed: false });
  else if (before.status === LiveSessionStatus.LIVE) {
    await touchLiveProducts(id, session, { closed: true });
  }
  await audit(actor, 'live.status', await snapshot(before, session), moved, session);
  return moved;
}

/** Schedules, starts, ends or moves back to draft (staff). */
export async function setLiveSessionStatus(
  actor: StaffActor,
  rawId: unknown,
  rawStatus: unknown,
): Promise<LiveSessionRecord> {
  const id = toObjectId(rawId);
  const to = parseInput(z.enum(LiveSessionStatus), rawStatus);
  try {
    return await withTransaction((session) => moveSession(actor, id, to, session));
  } catch (err) {
    // Two sessions started at once: the unique index lets only one be LIVE.
    if (isDuplicateKeyError(err)) throw alreadyRunning();
    throw err;
  }
}

/**
 * Job: starts SCHEDULED sessions whose start time came (when none is LIVE) and ends LIVE sessions
 * whose end time passed. Safe on several servers: each change is conditional on the status read.
 */
export async function runLiveSchedule(
  now = new Date(),
): Promise<{ started: number; ended: number }> {
  const SYSTEM = SYSTEM_ACTOR;
  let started = 0;
  let ended = 0;
  // LIVE past its end, or SCHEDULED whose whole slot passed (it can no longer start).
  const due = await LiveSessionModel.find({
    status: { $in: [LiveSessionStatus.LIVE, LiveSessionStatus.SCHEDULED] },
    endsAt: { $lte: now },
  })
    .limit(10)
    .lean<LiveSessionRecord[]>();
  for (const s of due) {
    try {
      await withTransaction((session) =>
        moveSession(SYSTEM, s._id, LiveSessionStatus.ENDED, session),
      );
      ended++;
    } catch (err) {
      if (!(err instanceof AppError)) throw err; // someone else ended it
    }
  }
  const toStart = await LiveSessionModel.find({
    status: LiveSessionStatus.SCHEDULED,
    startsAt: { $lte: now },
  })
    .sort({ startsAt: 1 })
    .limit(10)
    .lean<LiveSessionRecord[]>();
  for (const s of toStart) {
    try {
      await withTransaction((session) =>
        moveSession(SYSTEM, s._id, LiveSessionStatus.LIVE, session),
      );
      started++;
      break; // only one can be LIVE
    } catch (err) {
      if (isDuplicateKeyError(err)) break;
      if (!(err instanceof AppError)) throw err;
      // Not ready (product unpublished) or another one is live: stays SCHEDULED for staff to see.
      logger.warn({ code: s.code, error: err.code }, 'scheduled live session not started');
    }
  }
  return { started, ended };
}

// --- staff: read ---------------------------------------------------------------------------------

const ListArgs = zPageArgs.extend({ status: z.enum(LiveSessionStatus).nullish() }).strict();

export async function listLiveSessions(rawArgs: unknown): Promise<Connection<LiveSessionRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  const rows = await LiveSessionModel.find({
    ...(args.status ? { status: args.status } : {}),
    ...afterCursorFilter(args.after),
  })
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<LiveSessionRecord[]>();
  return toConnection(rows, args.first);
}

export async function getLiveSession(rawId: unknown): Promise<LiveSessionRecord | null> {
  return LiveSessionModel.findById(toObjectId(rawId)).lean<LiveSessionRecord>();
}

export interface LiveResults {
  visits: number;
  ordersPlaced: number;
  /** Not expired or cancelled. */
  orders: number;
  /** Units at the live price in those orders. */
  units: number;
  /** Totals of those orders (whole TZS), and how much of it is paid. */
  revenue: number;
  paidRevenue: number;
  unpaidRevenue: number;
}

const CLOSED: readonly OrderStatus[] = [OrderStatus.EXPIRED, OrderStatus.CANCELLED];

/** Per-session results for staff (orders placed through the session's live prices). */
export async function liveResults(s: LiveSessionRecord): Promise<LiveResults> {
  const orders = await OrderModel.find(
    { liveSessionId: s._id },
    { status: 1, total: 1, amountPaid: 1, amountRefunded: 1, lines: 1 },
  ).lean<Pick<OrderRecord, 'status' | 'total' | 'amountPaid' | 'amountRefunded' | 'lines'>[]>();
  const open = orders.filter((o) => !CLOSED.includes(o.status));
  const revenue = open.reduce((n, o) => n + o.total, 0);
  const paidRevenue = open.reduce((n, o) => n + o.amountPaid - o.amountRefunded, 0);
  return {
    visits: s.visits,
    ordersPlaced: orders.length,
    orders: open.length,
    units: open.reduce(
      (n, o) => n + o.lines.filter((l) => l.live).reduce((m, l) => m + l.quantity, 0),
      0,
    ),
    revenue,
    paidRevenue,
    unpaidRevenue: revenue - paidRevenue,
  };
}

// --- public: the link and the /live page ---------------------------------------------------------

export interface LiveLinkProduct {
  live: LiveProductRecord;
  /** Null when the product is no longer public. */
  product: ProductRecord | null;
  /** Only while the session is live. */
  livePrice: number | null;
  soldOut: boolean;
}

export interface LiveLink {
  session: LiveSessionRecord;
  isLive: boolean;
  ended: boolean;
  products: LiveLinkProduct[];
}

async function linkOf(s: LiveSessionRecord): Promise<LiveLink> {
  const now = new Date();
  const isLive = isLiveNow(s, now);
  const lives = await liveProductsOf(s._id);
  const products = await publicProductsByIds(lives.map((l) => l.productId));
  return {
    session: s,
    isLive,
    // An ended link (or one past its end time) still shows the products, at their normal price.
    ended: s.status === LiveSessionStatus.ENDED || (s.endsAt !== null && s.endsAt <= now),
    products: lives.map((live) => ({
      live,
      product: products.get(live.productId.toHexString()) ?? null,
      livePrice: isLive ? live.livePrice : null,
      soldOut: isLive && liveLeft(live) === 0,
    })),
  };
}

const zCode = z.string().max(20).transform(normalizeCode).pipe(z.string().length(LIVE_CODE_LENGTH));

/** The session a link opens. DRAFT sessions are not shown (not announced yet): NOT_FOUND. */
async function sessionByCode(rawCode: unknown): Promise<LiveSessionRecord> {
  const parsed = zCode.safeParse(rawCode);
  if (!parsed.success) throw notFound('Live session');
  const s = await LiveSessionModel.findOne({
    code: parsed.data,
    status: { $ne: LiveSessionStatus.DRAFT },
  }).lean<LiveSessionRecord>();
  if (!s) throw notFound('Live session');
  return s;
}

export async function liveLink(rawCode: unknown): Promise<LiveLink> {
  return linkOf(await sessionByCode(rawCode));
}

/** Opening `/l/{code}`: counted as a visit. Never an error for an ended session. */
export async function openLiveLink(rawCode: unknown, meta: RequestMeta): Promise<LiveLink> {
  await liveLimits.visitsByIp.hit(ipKey(meta.ip));
  const s = await sessionByCode(rawCode);
  await LiveSessionModel.updateOne({ _id: s._id }, { $inc: { visits: 1 } });
  return linkOf({ ...s, visits: s.visits + 1 });
}

/** The session that is live now, for the permanent `/live` page; null when none is. */
export async function currentLive(): Promise<LiveLink | null> {
  const s = await LiveSessionModel.findOne(liveNowFilter(new Date())).lean<LiveSessionRecord>();
  return s ? linkOf(s) : null;
}

/** Id of a non-draft session by code, for a cart arriving from a live link. */
export async function sessionIdForCode(rawCode: unknown): Promise<Types.ObjectId> {
  return (await sessionByCode(rawCode))._id;
}

// --- cart and checkout ---------------------------------------------------------------------------

/** What a cart linked to a session gets right now: null when the session is not live. */
export interface LiveOffer {
  session: LiveSessionRecord;
  /** Active session products by product id (hex). */
  products: Map<string, LiveProductRecord>;
}

export async function liveOffer(
  sessionId: Types.ObjectId,
  session?: ClientSession,
): Promise<LiveOffer | null> {
  const s = await LiveSessionModel.findById(
    sessionId,
    null,
    session ? { session } : {},
  ).lean<LiveSessionRecord>();
  if (!s || !isLiveNow(s)) return null;
  const products = await liveProductsOf(s._id, session);
  return { session: s, products: new Map(products.map((p) => [p.productId.toHexString(), p])) };
}

/**
 * Checkout, inside its transaction: takes the live units of the order, so parallel buyers can never
 * go past a live limit or a per-buyer maximum (conditional updates, like stock). The session is not
 * written (every live checkout would queue on it): ending it writes its products, which this
 * writes too, so a session ended meanwhile refuses the checkout (LIVE_ENDED) instead of giving the
 * live price.
 */
export async function takeLiveUnits(
  offer: LiveOffer,
  lines: { productId: Types.ObjectId; quantity: number }[],
  phone: string,
  session: ClientSession,
): Promise<void> {
  const ended = () =>
    new AppError(ErrorCode.LIVE_ENDED, 'The live session has ended. Check the new prices.');
  // Read again in this transaction (a read, so parallel checkouts do not queue on it): its end
  // time may have passed or been moved since the cart was quoted.
  const now = new Date();
  if (
    !(await LiveSessionModel.exists({ _id: offer.session._id, ...liveNowFilter(now) }).session(
      session,
    ))
  ) {
    throw ended();
  }
  for (const [productHex, quantity] of byProduct(lines)) {
    const productId = new Types.ObjectId(productHex);
    const taken = await LiveProductModel.findOneAndUpdate(
      {
        sessionId: offer.session._id,
        productId,
        active: true,
        closed: { $ne: true },
        $or: [
          { quantityLimit: null },
          { $expr: { $lte: [{ $add: ['$sold', quantity] }, '$quantityLimit'] } },
        ],
      },
      { $inc: { sold: quantity } },
      { returnDocument: 'after', session },
    ).lean<LiveProductRecord>();
    if (!taken) {
      const current = await LiveProductModel.findOne(
        { sessionId: offer.session._id, productId },
        null,
        {
          session,
        },
      ).lean<LiveProductRecord>();
      if (current?.closed) throw ended();
      throw new AppError(ErrorCode.LIVE_SOLD_OUT, 'Not that many left at the live price', {
        productId: productHex,
        left: current ? (liveLeft(current) ?? 0) : 0,
      });
    }
    const key = { sessionId: offer.session._id, productId, phone };
    // Equality on the unique key: MongoDB retries a parallel insert of the same key itself.
    await LiveBuyerModel.updateOne(key, { $setOnInsert: { units: 0 } }, { upsert: true, session });
    const max = taken.maxPerBuyer;
    const counted = await LiveBuyerModel.findOneAndUpdate(
      { ...key, ...(max === null ? {} : { units: { $lte: max - quantity } }) },
      { $inc: { units: quantity } },
      { returnDocument: 'after', session },
    ).lean();
    if (!counted) {
      const bought =
        (await LiveBuyerModel.findOne(key, { units: 1 }, { session }).lean())?.units ?? 0;
      throw new AppError(ErrorCode.LIVE_BUYER_LIMIT, `At most ${max} per buyer at the live price`, {
        productId: productHex,
        max,
        bought,
      });
    }
  }
}

function byProduct(lines: { productId: Types.ObjectId; quantity: number }[]): [string, number][] {
  const totals = new Map<string, number>();
  for (const l of lines)
    totals.set(
      l.productId.toHexString(),
      (totals.get(l.productId.toHexString()) ?? 0) + l.quantity,
    );
  return [...totals].sort(([a], [b]) => a.localeCompare(b));
}

/** Gives back (sign -1) or takes again (sign 1, no limit check) the live units of an order. */
async function adjustLiveUnits(
  order: OrderRecord,
  sign: 1 | -1,
  session: ClientSession,
): Promise<void> {
  if (!order.liveSessionId) return;
  const live = order.lines.filter((l) => l.live);
  for (const [productHex, quantity] of byProduct(live)) {
    const productId = new Types.ObjectId(productHex);
    const change = sign * quantity;
    await LiveProductModel.updateOne(
      {
        sessionId: order.liveSessionId,
        productId,
        ...(sign < 0 ? { sold: { $gte: quantity } } : {}),
      },
      { $inc: { sold: change } },
      { session },
    );
    await LiveBuyerModel.updateOne(
      {
        sessionId: order.liveSessionId,
        productId,
        phone: order.customer.phone,
        ...(sign < 0 ? { units: { $gte: quantity } } : {}),
      },
      { $inc: { units: change } },
      { upsert: sign > 0, session },
    );
  }
}

// Expired or cancelled: the live units go back. Paid after expiry (EXPIRED -> CONFIRMED): taken
// again, even past the limit, because the buyer has paid and the stock was re-reserved.
onOrderMoved(async (order, from, session) => {
  if (!order.liveSessionId) return;
  if (CLOSED.includes(order.status) && !CLOSED.includes(from))
    await adjustLiveUnits(order, -1, session);
  if (from === OrderStatus.EXPIRED && order.status === OrderStatus.CONFIRMED) {
    await adjustLiveUnits(order, 1, session);
  }
});
