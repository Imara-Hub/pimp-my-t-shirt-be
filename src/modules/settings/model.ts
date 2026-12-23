import mongoose, { Schema, type Types } from 'mongoose';
import { DEFAULT_LOW_STOCK_THRESHOLD } from '../../shared/stock.js';
import {
  localizedTextSchema as localizedText,
  type LocalizedText,
} from '../../shared/localized.js';

export type { LocalizedText };

export interface ShopContacts {
  phone: string | null;
  whatsapp: string | null;
  email: string | null;
  instagram: string | null;
  tiktok: string | null;
}

/** The one shop settings document (_id "shop"). */
export interface ShopSettingsRecord {
  _id: 'shop';
  name: LocalizedText;
  /** The SHOP_LOGO upload in use, and the public keys of its WebP versions (URLs are built on read). */
  logoUploadId: Types.ObjectId | null;
  logoKey: string | null;
  logoThumbnailKey: string | null;
  contacts: ShopContacts;
  pickupAddress: LocalizedText | null;
  /** How long an unpaid or unconfirmed order holds stock. */
  holdMinutes: number;
  /** Deposit for custom orders, whole percent. */
  depositPercent: number;
  payOnDeliveryEnabled: boolean;
  /** Largest order total (TZS) allowed with pay on delivery; null means no limit. */
  payOnDeliveryMaxAmount: number | null;
  /** A variant with this many or fewer available is "low stock" (staff) and "few left" (storefront). */
  lowStockThreshold: number;
  /** Buyers may collect from the pickup address (always free). */
  pickupEnabled: boolean;
  /** Delivery is free when the items' subtotal reaches this (TZS); null means never free. */
  freeDeliveryMinAmount: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export const SETTINGS_ID = 'shop';
export const SETTINGS_ENTITY = 'ShopSettings';

export const DEFAULT_SETTINGS: Omit<ShopSettingsRecord, '_id' | 'createdAt' | 'updatedAt'> = {
  name: { sw: 'Pimp My T-shirt', en: 'Pimp My T-shirt' },
  logoUploadId: null,
  logoKey: null,
  logoThumbnailKey: null,
  contacts: { phone: null, whatsapp: null, email: null, instagram: null, tiktok: null },
  pickupAddress: null,
  holdMinutes: 10,
  depositPercent: 50,
  payOnDeliveryEnabled: true,
  payOnDeliveryMaxAmount: null,
  lowStockThreshold: DEFAULT_LOW_STOCK_THRESHOLD,
  pickupEnabled: true,
  freeDeliveryMinAmount: null,
};

const contacts = new Schema<ShopContacts>(
  {
    phone: { type: String, default: null },
    whatsapp: { type: String, default: null },
    email: { type: String, default: null },
    instagram: { type: String, default: null },
    tiktok: { type: String, default: null },
  },
  { _id: false },
);

const settingsSchema = new Schema<ShopSettingsRecord>(
  {
    _id: { type: String, required: true },
    name: { type: localizedText, required: true },
    logoUploadId: { type: Schema.Types.ObjectId, ref: 'Upload', default: null },
    logoKey: { type: String, default: null },
    logoThumbnailKey: { type: String, default: null },
    contacts: { type: contacts, required: true },
    pickupAddress: { type: localizedText, default: null },
    holdMinutes: { type: Number, required: true, min: 5, max: 60 },
    depositPercent: { type: Number, required: true, min: 10, max: 100 },
    payOnDeliveryEnabled: { type: Boolean, required: true },
    payOnDeliveryMaxAmount: { type: Number, default: null, min: 0 },
    lowStockThreshold: { type: Number, required: true, min: 0, max: 1000 },
    pickupEnabled: { type: Boolean, required: true },
    freeDeliveryMinAmount: { type: Number, default: null, min: 1 },
  },
  { timestamps: true, versionKey: false },
);

export const ShopSettingsModel = mongoose.model<ShopSettingsRecord>(
  'ShopSettings',
  settingsSchema,
  'settings',
);
