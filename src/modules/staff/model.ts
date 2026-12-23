import mongoose, { Schema, type Types } from 'mongoose';
import { ALL_STAFF_ROLES, StaffStatus, type StaffRole } from '../../shared/roles.js';

/** A staff member as returned to resolvers (never includes the password hash). */
export interface StaffRecord {
  _id: Types.ObjectId;
  email: string;
  name: string;
  role: StaffRole;
  status: StaffStatus;
  mustChangePassword: boolean;
  /** Bumped to invalidate every access token issued before (disable, password change or reset). */
  tokenVersion: number;
  lastLoginAt?: Date | null;
  passwordChangedAt?: Date | null;
  createdBy?: Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StaffDoc extends StaffRecord {
  passwordHash: string;
}

const staffSchema = new Schema<StaffDoc>(
  {
    email: { type: String, required: true, trim: true, lowercase: true },
    name: { type: String, required: true, trim: true },
    role: { type: String, enum: ALL_STAFF_ROLES, required: true },
    status: {
      type: String,
      enum: Object.values(StaffStatus),
      required: true,
      default: StaffStatus.ACTIVE,
    },
    passwordHash: { type: String, required: true, select: false },
    mustChangePassword: { type: Boolean, required: true, default: false },
    tokenVersion: { type: Number, required: true, default: 0 },
    lastLoginAt: { type: Date, default: null },
    passwordChangedAt: { type: Date, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'Staff', default: null },
  },
  { timestamps: true },
);

staffSchema.index({ email: 1 }, { unique: true });
// Staff list filters and the "count active owners" rule.
staffSchema.index({ role: 1, status: 1, _id: -1 });
staffSchema.index({ status: 1, _id: -1 });

export const StaffModel = mongoose.model<StaffDoc>('Staff', staffSchema, 'staff');

/** Drops the password hash from a staff document or plain object. */
export function toStaffRecord(doc: StaffDoc | { toObject(): StaffDoc }): StaffRecord {
  const plain =
    'toObject' in doc && typeof doc.toObject === 'function' ? doc.toObject() : (doc as StaffDoc);
  const { passwordHash: _hash, ...record } = plain;
  return record;
}

/** entityType of staff audit entries. */
export const STAFF_ENTITY = 'Staff';

/** Lock name for every change that could affect the set of active OWNERs. */
export const OWNERS_LOCK = 'staff:active-owners';
