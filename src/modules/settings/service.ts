import type { ClientSession } from 'mongoose';
import { z } from 'zod';
import { isDuplicateKeyError } from '../../lib/mongo-errors.js';
import { withTransaction } from '../../lib/transactions.js';
import { zContactPhone } from '../../lib/phone.js';
import { parseInput } from '../../lib/validate.js';
import {
  zEmail,
  zLocalizedText,
  zMoneyTzs,
  zObjectId,
  zSocialHandle,
} from '../../shared/schemas.js';
import { attachUpload, detachUpload, variantKey } from '../uploads/service.js';
import { UploadPurpose } from '../uploads/rules.js';
import { recordChange, type Actor } from '../audit/service.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_ENTITY,
  SETTINGS_ID,
  ShopSettingsModel,
  type ShopSettingsRecord,
} from './model.js';

/**
 * Every field is optional: a missing field is left as it is. Fields that may be empty accept null
 * to clear them. Required settings (hold time, deposit, the pay-on-delivery switch) never accept null.
 */
const UpdateSettingsInput = z
  .object({
    name: zLocalizedText(100).optional(),
    /** A READY SHOP_LOGO upload (requestImageUpload + completeImageUpload), or null to remove the logo. */
    logoUploadId: zObjectId.nullable().optional(),
    contacts: z
      .object({
        phone: zContactPhone.nullable().optional(),
        whatsapp: zContactPhone.nullable().optional(),
        email: zEmail.nullable().optional(),
        instagram: zSocialHandle.nullable().optional(),
        tiktok: zSocialHandle.nullable().optional(),
      })
      .strict()
      .optional(),
    pickupAddress: zLocalizedText(500).nullable().optional(),
    holdMinutes: z.number().int().min(5).max(60).optional(),
    depositPercent: z.number().int().min(10).max(100).optional(),
    payOnDeliveryEnabled: z.boolean().optional(),
    payOnDeliveryMaxAmount: zMoneyTzs.nullable().optional(),
    lowStockThreshold: z.number().int().min(0).max(1000).optional(),
    pickupEnabled: z.boolean().optional(),
    freeDeliveryMinAmount: zMoneyTzs.pipe(z.number().min(1)).nullable().optional(),
  })
  .strict();

/**
 * Reads the settings. Only the very first read writes (it inserts the defaults); every later read is
 * a plain find, so public `shop` requests never write to the database.
 */
export async function getSettings(session?: ClientSession): Promise<ShopSettingsRecord> {
  const options = session ? { session } : {};
  const existing = await ShopSettingsModel.findById(
    SETTINGS_ID,
    null,
    options,
  ).lean<ShopSettingsRecord>();
  // Settings added by later features get their default until first saved.
  if (existing) return { ...DEFAULT_SETTINGS, ...existing };
  try {
    await ShopSettingsModel.create([{ _id: SETTINGS_ID, ...DEFAULT_SETTINGS }], options);
  } catch (err) {
    // Two first-ever reads at once: one insert wins, the other just reads it.
    if (!isDuplicateKeyError(err)) throw err;
  }
  return (await ShopSettingsModel.findById(SETTINGS_ID, null, options).lean<ShopSettingsRecord>())!;
}

/** Turns the validated input into a $set with dot paths, so contacts can be changed one at a time. */
function toSet(input: z.output<typeof UpdateSettingsInput>): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (key === 'logoUploadId') continue; // handled by applyLogo
    if (key === 'contacts' && value) {
      for (const [field, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) set[`contacts.${field}`] = v;
      }
    } else {
      set[key] = value;
    }
  }
  return set;
}

const LOGO_OWNER = { type: SETTINGS_ENTITY, id: SETTINGS_ID };

/** Attaches the new logo upload (or clears the logo) and frees the one it replaces. */
async function applyLogo(
  logoUploadId: string | null,
  before: ShopSettingsRecord,
  set: Record<string, unknown>,
  session: ClientSession,
): Promise<void> {
  if (logoUploadId === null) {
    Object.assign(set, { logoUploadId: null, logoKey: null, logoThumbnailKey: null });
  } else {
    const upload = await attachUpload(
      { uploadId: logoUploadId, purpose: UploadPurpose.SHOP_LOGO, owner: LOGO_OWNER },
      session,
    );
    Object.assign(set, {
      logoUploadId: upload._id,
      logoKey: variantKey(upload, 'large'),
      logoThumbnailKey: variantKey(upload, 'thumb'),
    });
  }
  if (before.logoUploadId && before.logoUploadId.toString() !== logoUploadId) {
    await detachUpload(before.logoUploadId, session);
  }
}

/** OWNER changes settings. The change and its audit entry are saved in one transaction. */
export async function updateSettings(actor: Actor, rawInput: unknown): Promise<ShopSettingsRecord> {
  const input = parseInput(UpdateSettingsInput, rawInput);

  return withTransaction(async (session) => {
    const set = toSet(input);
    const before = await getSettings(session);
    if (input.logoUploadId !== undefined) {
      await applyLogo(input.logoUploadId, before, set, session);
    }
    if (Object.keys(set).length === 0) return before;
    const saved = (await ShopSettingsModel.findOneAndUpdate(
      { _id: SETTINGS_ID },
      { $set: set },
      { returnDocument: 'after', runValidators: true, session },
    ).lean<ShopSettingsRecord>())!;
    // Same defaults as getSettings for fields saved before they existed, so the diff is only `set`.
    const after = { ...DEFAULT_SETTINGS, ...saved };
    await recordChange(
      {
        actor,
        action: 'settings.update',
        entityType: SETTINGS_ENTITY,
        entityId: SETTINGS_ID,
        before,
        after,
      },
      session,
    );
    return after;
  });
}
