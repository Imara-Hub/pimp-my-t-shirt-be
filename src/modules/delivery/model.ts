import mongoose, { Schema, type Types } from 'mongoose';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';

export interface EstimatedDays {
  min: number;
  max: number;
}

/** An area the shop delivers to, with one fee. Never deleted: switched off instead. */
export interface DeliveryZoneRecord {
  _id: Types.ObjectId;
  name: LocalizedText;
  /** The areas it covers, so buyers pick the right zone. */
  description: LocalizedText | null;
  /** Whole TZS (rule 1). */
  fee: number;
  estimatedDays: EstimatedDays;
  active: boolean;
  /** Pay on delivery allowed in this zone (the shop switch must be on too). */
  payOnDelivery: boolean;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

const daysSchema = new Schema<EstimatedDays>(
  { min: { type: Number, required: true, min: 0 }, max: { type: Number, required: true, min: 0 } },
  { _id: false },
);

const zoneSchema = new Schema<DeliveryZoneRecord>(
  {
    name: { type: localizedTextSchema, required: true },
    description: { type: localizedTextSchema, default: null },
    fee: { type: Number, required: true, min: 0 },
    estimatedDays: { type: daysSchema, required: true },
    active: { type: Boolean, required: true, default: true },
    payOnDelivery: { type: Boolean, required: true, default: true },
    sortOrder: { type: Number, required: true, default: 0 },
  },
  { timestamps: true, versionKey: false },
);
// Storefront list: active zones in order.
zoneSchema.index({ active: 1, sortOrder: 1, _id: 1 });

export const DeliveryZoneModel = mongoose.model<DeliveryZoneRecord>(
  'DeliveryZone',
  zoneSchema,
  'delivery_zones',
);
export const DELIVERY_ZONE_ENTITY = 'DeliveryZone';
