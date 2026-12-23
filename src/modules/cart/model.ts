import mongoose, { Schema, type Types } from 'mongoose';
import { DeliveryMethod } from '../../shared/delivery.js';

export interface CartLineRecord {
  variantId: Types.ObjectId;
  quantity: number;
  /** The unit price (TZS) the buyer last saw; a different current price is reported as a change. */
  seenUnitPrice: number;
  addedAt: Date;
}

export interface CartDeliveryRecord {
  method: DeliveryMethod;
  zoneId: Types.ObjectId | null;
}

/** A guest cart. Holds no stock: prices and availability are worked out again on every quote. */
export interface CartRecord {
  _id: Types.ObjectId;
  /** sha256 of the token only the buyer holds. */
  tokenHash: string;
  lines: CartLineRecord[];
  delivery: CartDeliveryRecord | null;
  /** The live session the buyer came from (`/l/{code}`): its prices apply while it is LIVE. */
  liveSessionId: Types.ObjectId | null;
  /** A discount code the buyer entered (upper case); checked again on every quote. */
  discountCode: string | null;
  /** Deleted by MongoDB after this (moved forward on every change). */
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<CartLineRecord>(
  {
    variantId: { type: Schema.Types.ObjectId, required: true },
    quantity: { type: Number, required: true, min: 1 },
    seenUnitPrice: { type: Number, required: true, min: 0 },
    addedAt: { type: Date, required: true },
  },
  { _id: false },
);

const deliverySchema = new Schema<CartDeliveryRecord>(
  {
    method: { type: String, enum: Object.values(DeliveryMethod), required: true },
    zoneId: { type: Schema.Types.ObjectId, default: null },
  },
  { _id: false },
);

const cartSchema = new Schema<CartRecord>(
  {
    tokenHash: { type: String, required: true, unique: true },
    lines: { type: [lineSchema], default: [] },
    delivery: { type: deliverySchema, default: null },
    liveSessionId: { type: Schema.Types.ObjectId, default: null },
    discountCode: { type: String, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
cartSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const CartModel = mongoose.model<CartRecord>('Cart', cartSchema, 'carts');
