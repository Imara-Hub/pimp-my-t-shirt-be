import mongoose, { Schema, type Types } from 'mongoose';
import { LiveSessionStatus } from '../../shared/live.js';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';

/** A TikTok live session (Feature 14). Its products live in `live_session_products`. */
export interface LiveSessionRecord {
  _id: Types.ObjectId;
  /** Short code for `/l/{code}`, unique for good. */
  code: string;
  title: LocalizedText;
  status: LiveSessionStatus;
  /** A SCHEDULED session goes LIVE at this time (job), if no other one is LIVE. */
  startsAt: Date | null;
  /** A LIVE session ends at this time; its live prices stop at once, before the job runs. */
  endsAt: Date | null;
  /** Off: buyers at the live price must pay online. */
  payOnDeliveryEnabled: boolean;
  /** Discount codes may lower its live prices (Feature 16). Off by default. */
  discountsAllowed: boolean;
  /** Times the link was opened. */
  visits: number;
  startedAt: Date | null;
  endedAt: Date | null;
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const sessionSchema = new Schema<LiveSessionRecord>(
  {
    code: { type: String, required: true },
    title: { type: localizedTextSchema, required: true },
    status: { type: String, enum: Object.values(LiveSessionStatus), required: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    payOnDeliveryEnabled: { type: Boolean, required: true, default: true },
    discountsAllowed: { type: Boolean, required: true, default: false },
    visits: { type: Number, required: true, default: 0 },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, required: true },
  },
  { timestamps: true, versionKey: false },
);
sessionSchema.index({ code: 1 }, { unique: true });
// Only one session can be LIVE at a time, also when two staff start one at once.
sessionSchema.index(
  { status: 1 },
  { unique: true, partialFilterExpression: { status: LiveSessionStatus.LIVE }, name: 'one_live' },
);
// Staff list (newest first, by status) and the schedule job.
sessionSchema.index({ status: 1, _id: -1 });
sessionSchema.index({ status: 1, startsAt: 1 });

export const LiveSessionModel = mongoose.model<LiveSessionRecord>(
  'LiveSession',
  sessionSchema,
  'live_sessions',
);

/** One product of a session. Removed products stay (inactive) so their sold count is kept. */
export interface LiveProductRecord {
  _id: Types.ObjectId;
  sessionId: Types.ObjectId;
  productId: Types.ObjectId;
  /** Whole TZS, for every variant of the product, only while the session is LIVE. */
  livePrice: number;
  /** Most units sold at the live price; null = only stock limits it. */
  quantityLimit: number | null;
  /** Units taken by orders that are not expired or cancelled. */
  sold: number;
  /** Most units one phone number can buy at the live price; null = no limit. */
  maxPerBuyer: number | null;
  active: boolean;
  position: number;
  /**
   * True once the session left LIVE. Ending a session (or changing it while live) writes every one
   * of its products in the same transaction, and a checkout writes the products it sells, so the
   * two can never both commit from an old read: a checkout racing the end retries and sees it.
   */
  closed: boolean;
  /** Last time the session changed while live (see `closed`). */
  sessionChangedAt: Date | null;
}

const productSchema = new Schema<LiveProductRecord>(
  {
    sessionId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    livePrice: { type: Number, required: true, min: 1 },
    quantityLimit: { type: Number, default: null, min: 0 },
    sold: { type: Number, required: true, default: 0, min: 0 },
    maxPerBuyer: { type: Number, default: null, min: 1 },
    active: { type: Boolean, required: true, default: true },
    position: { type: Number, required: true, default: 0 },
    closed: { type: Boolean, required: true, default: false },
    sessionChangedAt: { type: Date, default: null },
  },
  { versionKey: false },
);
productSchema.index({ sessionId: 1, productId: 1 }, { unique: true });

export const LiveProductModel = mongoose.model<LiveProductRecord>(
  'LiveProduct',
  productSchema,
  'live_session_products',
);

/** Units one phone bought of one session product (for maxPerBuyer). */
export interface LiveBuyerRecord {
  _id: Types.ObjectId;
  sessionId: Types.ObjectId;
  productId: Types.ObjectId;
  phone: string;
  units: number;
}

const buyerSchema = new Schema<LiveBuyerRecord>(
  {
    sessionId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    phone: { type: String, required: true },
    units: { type: Number, required: true, default: 0, min: 0 },
  },
  { versionKey: false },
);
buyerSchema.index({ sessionId: 1, productId: 1, phone: 1 }, { unique: true });

export const LiveBuyerModel = mongoose.model<LiveBuyerRecord>(
  'LiveBuyer',
  buyerSchema,
  'live_buyer_units',
);
