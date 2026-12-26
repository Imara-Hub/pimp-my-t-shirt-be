import mongoose, { Schema, type Types } from 'mongoose';
import { makeInsertOnly } from '../../lib/insert-only.js';
import { ALL_STAFF_ROLES, type StaffRole } from '../../shared/roles.js';
import {
  ReservationStatus,
  StockMovementType,
  type ReservationStatus as ReservationStatusType,
  type StockMovementType as StockMovementTypeType,
} from '../../shared/stock.js';
import { AuditActorType } from '../audit/model.js';

// --- movements --------------------------------------------------------------------------------

/** One change to a variant's stock (rule 5). Only ever inserted: never edited or deleted. */
export interface StockMovementRecord {
  _id: Types.ObjectId;
  type: StockMovementTypeType;
  variantId: Types.ObjectId;
  productId: Types.ObjectId;
  /** The variant's SKU when the change was made. */
  sku: string;
  /** Signed changes, and the values right after the change. */
  onHandChange: number;
  reservedChange: number;
  onHandAfter: number;
  reservedAfter: number;
  /** Staff reason (receive, adjust, write off) or why a hold was released (e.g. EXPIRED). */
  reason: string | null;
  note: string | null;
  reservationId: Types.ObjectId | null;
  /** What the reservation is for (e.g. an order id), set by the feature that reserves. */
  reference: string | null;
  actorType: AuditActorType;
  actorId: Types.ObjectId | null;
  actorRole: StaffRole | null;
  requestId: string | null;
  createdAt: Date;
}

export class StockMovementImmutableError extends Error {
  override name = 'StockMovementImmutableError';
  constructor() {
    super('Stock movements cannot be changed or deleted');
  }
}

const movementSchema = new Schema<StockMovementRecord>(
  {
    type: { type: String, enum: Object.values(StockMovementType), required: true },
    variantId: { type: Schema.Types.ObjectId, ref: 'Variant', required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    sku: { type: String, required: true },
    onHandChange: { type: Number, required: true },
    reservedChange: { type: Number, required: true },
    onHandAfter: { type: Number, required: true, min: 0 },
    reservedAfter: { type: Number, required: true, min: 0 },
    reason: { type: String, default: null },
    note: { type: String, default: null },
    reservationId: { type: Schema.Types.ObjectId, ref: 'StockReservation', default: null },
    reference: { type: String, default: null },
    actorType: { type: String, enum: Object.values(AuditActorType), required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'Staff', default: null },
    actorRole: { type: String, enum: [...ALL_STAFF_ROLES, null], default: null },
    requestId: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
// History lists are newest first (_id order) per variant or per product.
movementSchema.index({ variantId: 1, _id: -1 });
movementSchema.index({ productId: 1, _id: -1 });
movementSchema.index({ reservationId: 1 });

makeInsertOnly(movementSchema, () => new StockMovementImmutableError());

export const StockMovementModel = mongoose.model<StockMovementRecord>(
  'StockMovement',
  movementSchema,
  'stock_movements',
);

// --- reservations -----------------------------------------------------------------------------

export interface ReservationLine {
  variantId: Types.ObjectId;
  productId: Types.ObjectId;
  sku: string;
  quantity: number;
  /** Set when the line is held in the POS (its POS SKU); its stock is the POS's. */
  posSku?: string | null;
}

/** Stock set aside for one order (rule 6). Lines are fixed once created. */
export interface ReservationRecord {
  _id: Types.ObjectId;
  status: ReservationStatusType;
  lines: ReservationLine[];
  /** When a HELD reservation is released by the expiry job; null in every other status. */
  expiresAt: Date | null;
  /** What it is for (e.g. an order id), set by the feature that reserves. */
  reference: string | null;
  confirmedAt: Date | null;
  committedAt: Date | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  /**
   * The POS hold of its POS lines (the online shop's requestId): its later steps (confirm, sell,
   * release, return) are sent to the POS. Null when nothing is held in the POS.
   */
  posRequestId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<ReservationLine>(
  {
    variantId: { type: Schema.Types.ObjectId, ref: 'Variant', required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    sku: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    posSku: { type: String, default: null },
  },
  { _id: false },
);

const reservationSchema = new Schema<ReservationRecord>(
  {
    status: { type: String, enum: Object.values(ReservationStatus), required: true },
    lines: { type: [lineSchema], required: true },
    expiresAt: { type: Date, default: null },
    reference: { type: String, default: null },
    confirmedAt: { type: Date, default: null },
    committedAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    releaseReason: { type: String, default: null },
    posRequestId: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);
// The expiry job looks for HELD reservations past their expiry.
reservationSchema.index({ status: 1, expiresAt: 1 });
reservationSchema.index({ reference: 1 });

export const ReservationModel = mongoose.model<ReservationRecord>(
  'StockReservation',
  reservationSchema,
  'stock_reservations',
);
