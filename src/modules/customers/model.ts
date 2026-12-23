import mongoose, { Schema, type Types } from 'mongoose';
import {
  PhoneConfirmationPurpose,
  PhoneConfirmationStatus,
  type PhoneConfirmationPurpose as Purpose,
  type PhoneConfirmationStatus as Status,
} from '../../shared/customers.js';

// --- customers --------------------------------------------------------------------------------

/**
 * A buyer, known by phone number. Created and updated from their orders (customers have no accounts
 * and never log in). Staff only.
 */
export interface CustomerRecord {
  _id: Types.ObjectId;
  /** E.164, unique. */
  phone: string;
  /** The name on their latest order. */
  name: string;
  email: string | null;
  orderCount: number;
  firstOrderAt: Date;
  lastOrderAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const customerSchema = new Schema<CustomerRecord>(
  {
    phone: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, default: null },
    orderCount: { type: Number, required: true, min: 0 },
    firstOrderAt: { type: Date, required: true },
    lastOrderAt: { type: Date, required: true },
  },
  { timestamps: true, versionKey: false },
);
customerSchema.index({ phone: 1 }, { unique: true });
// Staff list: most recent buyers first.
customerSchema.index({ lastOrderAt: -1, _id: -1 });

export const CustomerModel = mongoose.model<CustomerRecord>(
  'Customer',
  customerSchema,
  'customers',
);

// --- phone confirmations ----------------------------------------------------------------------

/**
 * An SMS code that confirms a phone number for one thing (a pay-on-delivery order). It never logs
 * anyone in. Only an HMAC of the current code is stored.
 */
export interface PhoneConfirmationRecord {
  _id: Types.ObjectId;
  phone: string;
  purpose: Purpose;
  /** What is being confirmed, e.g. an order id. One confirmation per purpose and reference. */
  reference: string;
  language: 'sw' | 'en';
  status: Status;
  codeHash: string;
  /** Wrong codes entered for the current code. */
  attempts: number;
  /** Codes sent so far (the first one plus resends). */
  sends: number;
  lastSentAt: Date;
  expiresAt: Date;
  confirmedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const confirmationSchema = new Schema<PhoneConfirmationRecord>(
  {
    phone: { type: String, required: true },
    purpose: { type: String, enum: Object.values(PhoneConfirmationPurpose), required: true },
    reference: { type: String, required: true },
    language: { type: String, enum: ['sw', 'en'], required: true },
    status: { type: String, enum: Object.values(PhoneConfirmationStatus), required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, required: true, min: 0 },
    sends: { type: Number, required: true, min: 1 },
    lastSentAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    confirmedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
confirmationSchema.index({ purpose: 1, reference: 1 }, { unique: true });

export const PhoneConfirmationModel = mongoose.model<PhoneConfirmationRecord>(
  'PhoneConfirmation',
  confirmationSchema,
  'phone_confirmations',
);
