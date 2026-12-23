import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import type { StaffActor } from '../../graphql/require-staff.js';
import { isDuplicateKeyError } from '../../lib/mongo-errors.js';
import { afterCursorFilter, toConnection, type Connection } from '../../lib/pagination.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { DISCOUNT_CODE_PATTERN, DiscountRefusal, DiscountType } from '../../shared/discounts.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { OrderStatus } from '../../shared/orders.js';
import { zMoneyTzs, zPageArgs, zText } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit } from '../audit/service.js';
import { onOrderMoved } from '../orders/hooks.js';
import type { OrderRecord } from '../orders/model.js';
import {
  DISCOUNT_ENTITY,
  DiscountCodeModel,
  DiscountPhoneUseModel,
  type DiscountCodeRecord,
} from './model.js';

/** Upper case, no spaces: how a code is stored and looked up. */
export const normalizeDiscountCode = (raw: string): string => raw.trim().toUpperCase();

const zCode = z
  .string()
  .max(40)
  .transform(normalizeDiscountCode)
  .refine((c) => DISCOUNT_CODE_PATTERN.test(c), '3-30 letters, digits or dashes');

// --- staff: managing codes ----------------------------------------------------------------------

const Fields = {
  description: zText(300).nullish(),
  type: z.enum(DiscountType),
  value: z.number().int().min(1).max(1_000_000_000),
  startsAt: z.coerce.date().nullish(),
  endsAt: z.coerce.date().nullish(),
  minOrderAmount: zMoneyTzs.optional(),
  maxUses: z.number().int().min(1).max(1_000_000).nullish(),
  maxUsesPerPhone: z.number().int().min(1).max(1_000).nullish(),
  active: z.boolean().optional(),
};

type Checked = Partial<Pick<DiscountCodeRecord, 'type' | 'value' | 'startsAt' | 'endsAt'>>;

/** Rules across fields (also for an update, checked against the code as it will be). */
function fieldProblems(v: Checked): Record<string, string> {
  const problems: Record<string, string> = {};
  if (v.type === DiscountType.PERCENT && v.value !== undefined && v.value > 100) {
    problems.value = 'a percent is at most 100';
  }
  if (v.startsAt && v.endsAt && v.endsAt.getTime() <= v.startsAt.getTime()) {
    problems.endsAt = 'must be after startsAt';
  }
  return problems;
}

const CreateInput = z
  .object({ code: zCode, ...Fields })
  .strict()
  .superRefine((v, ctx) => {
    for (const [path, message] of Object.entries(fieldProblems(v))) {
      ctx.addIssue({ code: 'custom', path: [path], message });
    }
  });
const UpdateInput = z.object(Fields).partial().strict();

function codeTaken(err: unknown): never {
  if (isDuplicateKeyError(err)) {
    throw new AppError(ErrorCode.DISCOUNT_CODE_TAKEN, 'Another discount has this code');
  }
  throw err;
}

/** OWNER, MANAGER: a new code (audited). */
export async function createDiscount(
  actor: StaffActor,
  rawInput: unknown,
): Promise<DiscountCodeRecord> {
  const input = parseInput(CreateInput, rawInput);
  return withTransaction(async (session) => {
    const [created] = await DiscountCodeModel.create(
      [
        {
          code: input.code,
          description: input.description ?? null,
          type: input.type,
          value: input.value,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          minOrderAmount: input.minOrderAmount ?? 0,
          maxUses: input.maxUses ?? null,
          maxUsesPerPhone: input.maxUsesPerPhone ?? null,
          uses: 0,
          active: input.active ?? true,
          createdBy: new Types.ObjectId(actor.staffId),
        },
      ],
      { session },
    ).catch(codeTaken);
    const record = created!.toObject<DiscountCodeRecord>();
    await recordAudit(
      {
        actor,
        action: 'discount.create',
        entityType: DISCOUNT_ENTITY,
        entityId: record._id,
        after: auditSnapshot(record),
      },
      session,
    );
    return record;
  });
}

/**
 * OWNER, MANAGER: changes a code (audited). The code itself never changes. Orders already placed
 * keep their discount (snapshot).
 */
export async function updateDiscount(
  actor: StaffActor,
  rawId: unknown,
  rawInput: unknown,
): Promise<DiscountCodeRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateInput, rawInput);
  return withTransaction(async (session) => {
    const before = await DiscountCodeModel.findById(id, null, {
      session,
    }).lean<DiscountCodeRecord>();
    if (!before) throw notFound('Discount');
    const problems = fieldProblems({ ...before, ...input });
    if (Object.keys(problems).length) {
      throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', { fields: problems });
    }
    const after = await DiscountCodeModel.findOneAndUpdate(
      { _id: id },
      { $set: input },
      {
        returnDocument: 'after',
        session,
      },
    ).lean<DiscountCodeRecord>();
    await recordAudit(
      {
        actor,
        action: 'discount.update',
        entityType: DISCOUNT_ENTITY,
        entityId: id,
        before: auditSnapshot(before),
        after: auditSnapshot(after!),
      },
      session,
    );
    return after!;
  });
}

const ListArgs = zPageArgs.extend({ active: z.boolean().nullish() });

export async function listDiscounts(rawArgs: unknown): Promise<Connection<DiscountCodeRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  const rows = await DiscountCodeModel.find({
    ...(typeof args.active === 'boolean' ? { active: args.active } : {}),
    ...afterCursorFilter(args.after),
  })
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<DiscountCodeRecord[]>();
  return toConnection(rows, args.first);
}

export async function getDiscount(rawId: unknown): Promise<DiscountCodeRecord> {
  const found = await DiscountCodeModel.findById(toObjectId(rawId)).lean<DiscountCodeRecord>();
  if (!found) throw notFound('Discount');
  return found;
}

// --- the amount ---------------------------------------------------------------------------------

export interface DiscountItems {
  /** Every item (before any discount). */
  subtotal: number;
  /** The items the code may lower: not at a live price, unless the session allows discounts. */
  eligibleSubtotal: number;
}

export type DiscountCheck =
  | { ok: true; discount: DiscountCodeRecord; amount: number }
  | { ok: false; reason: DiscountRefusal; discount: DiscountCodeRecord | null };

/** Why the code cannot be used now (dates, switch, uses), or null when it can. */
function closedReason(d: DiscountCodeRecord, now: Date): DiscountRefusal | null {
  if (!d.active) return DiscountRefusal.INACTIVE;
  if (d.startsAt && d.startsAt.getTime() > now.getTime()) return DiscountRefusal.NOT_STARTED;
  if (d.endsAt && d.endsAt.getTime() <= now.getTime()) return DiscountRefusal.ENDED;
  if (d.maxUses !== null && d.uses >= d.maxUses) return DiscountRefusal.USED_UP;
  return null;
}

/** The discount in whole TZS (rule 1): a percent rounds down; never more than the eligible items. */
export function discountAmount(d: Pick<DiscountCodeRecord, 'type' | 'value'>, eligible: number) {
  const raw = d.type === DiscountType.PERCENT ? Math.floor((eligible * d.value) / 100) : d.value;
  return Math.max(0, Math.min(raw, eligible));
}

/**
 * What `code` takes off these items now, worked out by the server (rule 2), or why it cannot be
 * used. The per-phone limit is checked only at checkout (the cart has no phone).
 */
export async function checkDiscount(
  code: string,
  items: DiscountItems,
  session?: ClientSession,
  now = new Date(),
): Promise<DiscountCheck> {
  const discount = await DiscountCodeModel.findOne(
    { code: normalizeDiscountCode(code) },
    null,
    session ? { session } : {},
  ).lean<DiscountCodeRecord>();
  if (!discount) return { ok: false, reason: DiscountRefusal.NOT_FOUND, discount: null };
  const closed = closedReason(discount, now);
  if (closed) return { ok: false, reason: closed, discount };
  if (items.subtotal < discount.minOrderAmount) {
    return { ok: false, reason: DiscountRefusal.BELOW_MINIMUM, discount };
  }
  const amount = discountAmount(discount, items.eligibleSubtotal);
  // Nothing it may lower although there are items: they are all at a live price.
  if (amount <= 0 && items.subtotal > 0) {
    return { ok: false, reason: DiscountRefusal.NOT_FOR_LIVE, discount };
  }
  return { ok: true, discount, amount };
}

export function refusalError(check: Extract<DiscountCheck, { ok: false }>): AppError {
  return new AppError(ErrorCode.DISCOUNT_UNAVAILABLE, 'This discount code cannot be used', {
    reason: check.reason,
    ...(check.reason === DiscountRefusal.BELOW_MINIMUM && check.discount
      ? { minOrderAmount: check.discount.minOrderAmount }
      : {}),
  });
}

/** The code is normalised and well formed (cart input); BAD_USER_INPUT otherwise. */
export const parseDiscountCode = (raw: unknown): string =>
  parseInput(z.object({ code: zCode }), { code: raw }).code;

// --- uses, counted with the order ---------------------------------------------------------------

/**
 * Takes one use of the code for an order, inside the checkout transaction (one conditional write
 * on the code, then on the phone's count): parallel orders can never pass maxUses or
 * maxUsesPerPhone. DISCOUNT_UNAVAILABLE or DISCOUNT_LIMIT_REACHED otherwise.
 */
export async function takeDiscountUse(
  discountId: Types.ObjectId,
  phone: string,
  session: ClientSession,
  now = new Date(),
): Promise<void> {
  const taken = await DiscountCodeModel.findOneAndUpdate(
    {
      _id: discountId,
      active: true,
      $and: [
        { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
        { $or: [{ endsAt: null }, { endsAt: { $gt: now } }] },
        { $or: [{ maxUses: null }, { $expr: { $lt: ['$uses', '$maxUses'] } }] },
      ],
    },
    { $inc: { uses: 1 } },
    { returnDocument: 'after', session },
  ).lean<DiscountCodeRecord>();
  if (!taken) {
    const current = await DiscountCodeModel.findById(discountId, null, {
      session,
    }).lean<DiscountCodeRecord>();
    throw refusalError({
      ok: false,
      reason: current
        ? (closedReason(current, now) ?? DiscountRefusal.USED_UP)
        : DiscountRefusal.NOT_FOUND,
      discount: current,
    });
  }
  const mine = await DiscountPhoneUseModel.findOneAndUpdate(
    { discountId, phone },
    { $inc: { uses: 1 } },
    { upsert: true, returnDocument: 'after', session },
  ).lean();
  if (taken.maxUsesPerPhone !== null && mine.uses > taken.maxUsesPerPhone) {
    throw new AppError(ErrorCode.DISCOUNT_LIMIT_REACHED, 'This phone already used the code', {
      max: taken.maxUsesPerPhone,
    });
  }
}

async function moveUse(order: OrderRecord, by: 1 | -1, session: ClientSession): Promise<void> {
  if (!order.discountId) return;
  const floor = by === -1 ? { uses: { $gte: 1 } } : {};
  await DiscountCodeModel.updateOne(
    { _id: order.discountId, ...floor },
    { $inc: { uses: by } },
    {
      session,
    },
  );
  await DiscountPhoneUseModel.updateOne(
    { discountId: order.discountId, phone: order.customer.phone, ...floor },
    { $inc: { uses: by } },
    { upsert: by === 1, session },
  );
}

/**
 * Expired and cancelled orders give their use back (same transaction as the status change). A
 * payment after expiry that brings the order back takes it again, even past the limit: the buyer
 * already paid that price.
 */
onOrderMoved(async (order, from, session) => {
  const closed = (s: OrderStatus) => s === OrderStatus.EXPIRED || s === OrderStatus.CANCELLED;
  if (closed(order.status) && !closed(from)) await moveUse(order, -1, session);
  else if (from === OrderStatus.EXPIRED && order.status === OrderStatus.CONFIRMED) {
    await moveUse(order, 1, session);
  }
});
