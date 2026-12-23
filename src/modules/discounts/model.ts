import mongoose, { Schema, type Types } from 'mongoose';
import { DiscountType } from '../../shared/discounts.js';

export interface DiscountCodeRecord {
  _id: Types.ObjectId;
  /** Upper case, unique. */
  code: string;
  /** For staff: what the code is for. */
  description: string | null;
  type: DiscountType;
  /** Whole percent (1-100) or whole TZS. */
  value: number;
  startsAt: Date | null;
  endsAt: Date | null;
  /** The items (before the discount) must come to at least this, in TZS; 0 = no minimum. */
  minOrderAmount: number;
  /** Most orders in all; null = no limit. */
  maxUses: number | null;
  /** Most orders per phone number; null = no limit. */
  maxUsesPerPhone: number | null;
  /** Orders using it now (expired and cancelled orders give their use back). */
  uses: number;
  active: boolean;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const discountSchema = new Schema<DiscountCodeRecord>(
  {
    code: { type: String, required: true },
    description: { type: String, default: null },
    type: { type: String, enum: Object.values(DiscountType), required: true },
    value: { type: Number, required: true, min: 1 },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    minOrderAmount: { type: Number, required: true, default: 0, min: 0 },
    maxUses: { type: Number, default: null, min: 1 },
    maxUsesPerPhone: { type: Number, default: null, min: 1 },
    uses: { type: Number, required: true, default: 0, min: 0 },
    active: { type: Boolean, required: true, default: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, versionKey: false },
);
discountSchema.index({ code: 1 }, { unique: true });
discountSchema.index({ active: 1, _id: -1 });

export const DISCOUNT_ENTITY = 'discount_code';

export const DiscountCodeModel = mongoose.model<DiscountCodeRecord>(
  'DiscountCode',
  discountSchema,
  'discount_codes',
);

/** How many orders of one phone number use a code now. */
export interface DiscountPhoneUseRecord {
  _id: Types.ObjectId;
  discountId: Types.ObjectId;
  phone: string;
  uses: number;
}

const phoneUseSchema = new Schema<DiscountPhoneUseRecord>(
  {
    discountId: { type: Schema.Types.ObjectId, required: true },
    phone: { type: String, required: true },
    uses: { type: Number, required: true, default: 0, min: 0 },
  },
  { versionKey: false },
);
phoneUseSchema.index({ discountId: 1, phone: 1 }, { unique: true });

export const DiscountPhoneUseModel = mongoose.model<DiscountPhoneUseRecord>(
  'DiscountPhoneUse',
  phoneUseSchema,
  'discount_phone_uses',
);
