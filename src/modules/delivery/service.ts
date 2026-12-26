import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import {
  DeliveryMethod,
  MAX_DELIVERY_DAYS,
  MAX_DELIVERY_FEE,
  PayOnDeliveryBlock,
} from '../../shared/delivery.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { zLocalizedText, zMoneyTzs, zObjectId } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit, recordChange, type Actor } from '../audit/service.js';
import type { ShopSettingsRecord } from '../settings/model.js';
import { getSettings } from '../settings/service.js';
import {
  DELIVERY_ZONE_ENTITY,
  DeliveryZoneModel,
  type DeliveryZoneRecord,
  type EstimatedDays,
} from './model.js';

// --- zones (MANAGER) --------------------------------------------------------------------------

const zDays = z.number().int().min(0).max(MAX_DELIVERY_DAYS);
const zEstimatedDays = z
  .object({ min: zDays, max: zDays })
  .strict()
  .refine((d) => d.max >= d.min, { path: ['max'], message: 'must not be less than min' });

const ZoneInput = z
  .object({
    name: zLocalizedText(80),
    description: zLocalizedText(300).nullish(),
    fee: zMoneyTzs.pipe(z.number().max(MAX_DELIVERY_FEE)),
    estimatedDays: zEstimatedDays,
    active: z.boolean().optional(),
    payOnDelivery: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
const UpdateZoneInput = ZoneInput.partial().strict();

/** Every zone in order; the storefront gets the active ones only. */
export async function listZones(options: { includeInactive: boolean }) {
  return DeliveryZoneModel.find(options.includeInactive ? {} : { active: true })
    .sort({ sortOrder: 1, _id: 1 })
    .lean<DeliveryZoneRecord[]>();
}

export async function getZone(rawId: unknown): Promise<DeliveryZoneRecord> {
  const zone = await DeliveryZoneModel.findById(toObjectId(rawId)).lean<DeliveryZoneRecord>();
  if (!zone) throw notFound('Delivery zone');
  return zone;
}

/** Audited as delivery_zone.create. */
export async function createZone(actor: Actor, rawInput: unknown): Promise<DeliveryZoneRecord> {
  const input = parseInput(ZoneInput, rawInput);
  return withTransaction(async (session) => {
    const [doc] = await DeliveryZoneModel.create(
      [{ ...input, description: input.description ?? null }],
      {
        session,
      },
    );
    const zone = doc!.toObject<DeliveryZoneRecord>();
    await recordAudit(
      {
        actor,
        action: 'delivery_zone.create',
        entityType: DELIVERY_ZONE_ENTITY,
        entityId: zone._id,
        after: auditSnapshot(zone),
      },
      session,
    );
    return zone;
  });
}

/** Changes a zone (fee, name, switches...). Audited as delivery_zone.update with the changed fields. */
export async function updateZone(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<DeliveryZoneRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateZoneInput, rawInput);
  return withTransaction(async (session) => {
    const before = await DeliveryZoneModel.findById(id, null, {
      session,
    }).lean<DeliveryZoneRecord>();
    if (!before) throw notFound('Delivery zone');
    // zod leaves out the fields that were not sent; null clears the description.
    if (Object.keys(input).length === 0) return before;
    const after = (await DeliveryZoneModel.findOneAndUpdate(
      { _id: id },
      { $set: input },
      { returnDocument: 'after', session },
    ).lean<DeliveryZoneRecord>())!;
    await recordChange(
      {
        actor,
        action: 'delivery_zone.update',
        entityType: DELIVERY_ZONE_ENTITY,
        entityId: id,
        before,
        after,
      },
      session,
    );
    return after;
  });
}

// --- quote ------------------------------------------------------------------------------------

/**
 * The only input a delivery price is worked out from. Strict: an amount sent by a client (e.g. a
 * `fee`) is refused, never used (rule 2).
 */
const QuoteInput = z
  .object({
    method: z.enum(DeliveryMethod),
    zoneId: z.union([z.instanceof(Types.ObjectId), zObjectId]).nullish(),
    /** The items' subtotal, worked out by the server (cart or order). */
    subtotal: zMoneyTzs,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.method === DeliveryMethod.DELIVERY && !v.zoneId) {
      ctx.addIssue({ code: 'custom', path: ['zoneId'], message: 'is required for delivery' });
    }
    if (v.method === DeliveryMethod.PICKUP && v.zoneId) {
      ctx.addIssue({ code: 'custom', path: ['zoneId'], message: 'must be left out for pickup' });
    }
  });
export type QuoteDeliveryInput = z.input<typeof QuoteInput>;

export interface DeliveryQuote {
  method: DeliveryMethod;
  zone: DeliveryZoneRecord | null;
  /** What the buyer pays for delivery (0 for pickup or free delivery). */
  fee: number;
  /** The zone's normal fee (0 for pickup), to show what free delivery saved. */
  standardFee: number;
  freeDeliveryApplied: boolean;
  estimatedDays: EstimatedDays | null;
  /** Whether pay on delivery / at pickup may be offered, and if not, why. */
  payOnDeliveryAllowed: boolean;
  payOnDeliveryBlock: PayOnDeliveryBlock | null;
}

function payOnDelivery(
  settings: ShopSettingsRecord,
  zone: DeliveryZoneRecord | null,
  total: number,
): PayOnDeliveryBlock | null {
  if (!settings.payOnDeliveryEnabled) return PayOnDeliveryBlock.SHOP_DISABLED;
  if (zone && !zone.payOnDelivery) return PayOnDeliveryBlock.ZONE_DISABLED;
  if (settings.payOnDeliveryMaxAmount !== null && total > settings.payOnDeliveryMaxAmount) {
    return PayOnDeliveryBlock.OVER_MAXIMUM;
  }
  return null;
}

/**
 * The delivery price, always from the server: the zone's stored fee (or 0 for pickup), free when
 * the subtotal reaches the shop's free-delivery amount. Also whether pay on delivery may be offered
 * (shop switch, zone switch, and total = subtotal + fee within the maximum). Cart (Feature 9) and
 * placeOrder (Feature 10) use only this. Pass `session` inside a transaction.
 */
export async function quoteDelivery(
  rawInput: QuoteDeliveryInput,
  session?: ClientSession,
): Promise<DeliveryQuote> {
  const input = parseInput(QuoteInput, rawInput);
  const settings = await getSettings(session);

  if (input.method === DeliveryMethod.PICKUP) {
    if (!settings.pickupEnabled) {
      throw new AppError(ErrorCode.PICKUP_UNAVAILABLE, 'Shop pickup is not available');
    }
    const block = payOnDelivery(settings, null, input.subtotal);
    return {
      method: DeliveryMethod.PICKUP,
      zone: null,
      fee: 0,
      standardFee: 0,
      freeDeliveryApplied: false,
      estimatedDays: null,
      payOnDeliveryAllowed: block === null,
      payOnDeliveryBlock: block,
    };
  }

  const zone = await DeliveryZoneModel.findOne(
    { _id: input.zoneId, active: true },
    null,
    session ? { session } : {},
  ).lean<DeliveryZoneRecord>();
  if (!zone) {
    throw new AppError(ErrorCode.DELIVERY_ZONE_UNAVAILABLE, 'This delivery zone is not available');
  }
  const free =
    settings.freeDeliveryMinAmount !== null && input.subtotal >= settings.freeDeliveryMinAmount;
  const fee = free ? 0 : zone.fee;
  const block = payOnDelivery(settings, zone, input.subtotal + fee);
  return {
    method: DeliveryMethod.DELIVERY,
    zone,
    fee,
    standardFee: zone.fee,
    freeDeliveryApplied: free && zone.fee > 0,
    estimatedDays: zone.estimatedDays,
    payOnDeliveryAllowed: block === null,
    payOnDeliveryBlock: block,
  };
}

// --- storefront -------------------------------------------------------------------------------

export interface DeliveryOptionsView {
  zones: DeliveryZoneRecord[];
  settings: ShopSettingsRecord;
}

/** What the storefront shows before checkout: active zones, pickup, the free-delivery amount. */
export async function deliveryOptions(): Promise<DeliveryOptionsView> {
  const [zones, settings] = await Promise.all([
    listZones({ includeInactive: false }),
    getSettings(),
  ]);
  return { zones, settings };
}
