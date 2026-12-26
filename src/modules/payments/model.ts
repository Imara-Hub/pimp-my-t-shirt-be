import mongoose, { Schema, type Types } from 'mongoose';
import { PaymentAttemptStatus } from '../../shared/payments.js';

export interface PaymentRefundRecord {
  method: string;
  reference: string;
  note: string | null;
  by: Types.ObjectId;
  at: Date;
}

export interface PaymentRecord {
  /** Also the reference we send to the gateway. */
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  provider: string;
  /** The gateway's id; null until it answered the initiate call. */
  providerReference: string | null;
  /** Whole TZS: the order total when the attempt started. */
  amount: number;
  currency: 'TZS';
  phone: string;
  status: PaymentAttemptStatus;
  /** Money that arrived but must be given back (e.g. a second payment for a paid order). */
  refundDue: boolean;
  /** Why it failed or did not match (for staff); never shown to buyers. */
  note: string | null;
  /** What the gateway reported, when it did not match. */
  reported: { reference: string; amount: number; currency: string } | null;
  lastCheckedAt: Date | null;
  settledAt: Date | null;
  /** Set when the OWNER recorded giving this money back (refundDue is then false). */
  refund: PaymentRefundRecord | null;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<PaymentRecord>(
  {
    orderId: { type: Schema.Types.ObjectId, required: true },
    provider: { type: String, required: true },
    providerReference: { type: String, default: null },
    amount: { type: Number, required: true, min: 1 },
    currency: { type: String, enum: ['TZS'], required: true },
    phone: { type: String, required: true },
    status: { type: String, enum: Object.values(PaymentAttemptStatus), required: true },
    refundDue: { type: Boolean, required: true, default: false },
    note: { type: String, default: null },
    reported: {
      type: new Schema({ reference: String, amount: Number, currency: String }, { _id: false }),
      default: null,
    },
    lastCheckedAt: { type: Date, default: null },
    settledAt: { type: Date, default: null },
    refund: {
      type: new Schema(
        {
          method: { type: String, required: true },
          reference: { type: String, required: true },
          note: { type: String, default: null },
          by: { type: Schema.Types.ObjectId, required: true },
          at: { type: Date, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: true, versionKey: false },
);
// One attempt at a time per order: a second prompt waits until the first has an answer.
paymentSchema.index(
  { orderId: 1 },
  { unique: true, partialFilterExpression: { status: PaymentAttemptStatus.PENDING } },
);
paymentSchema.index({ orderId: 1, createdAt: -1 });
paymentSchema.index(
  { provider: 1, providerReference: 1 },
  { unique: true, partialFilterExpression: { providerReference: { $type: 'string' } } },
);
// The job: PENDING attempts by age.
paymentSchema.index({ status: 1, createdAt: 1 });
// Staff: payments whose money must go back, newest first.
paymentSchema.index({ refundDue: 1, _id: -1 });

export const PaymentModel = mongoose.model<PaymentRecord>('Payment', paymentSchema, 'payments');

/** Every webhook we accepted, by the gateway's event id: a duplicate is recognised and ignored. */
export interface WebhookEventRecord {
  _id: Types.ObjectId;
  provider: string;
  eventId: string;
  providerReference: string;
  receivedAt: Date;
  /** Null until handled; a failed handling is retried when the gateway sends the event again. */
  processedAt: Date | null;
  outcome: string | null;
}

const webhookEventSchema = new Schema<WebhookEventRecord>(
  {
    provider: { type: String, required: true },
    eventId: { type: String, required: true },
    providerReference: { type: String, required: true },
    receivedAt: { type: Date, required: true },
    processedAt: { type: Date, default: null },
    outcome: { type: String, default: null },
  },
  { versionKey: false },
);
webhookEventSchema.index({ provider: 1, eventId: 1 }, { unique: true });

export const WebhookEventModel = mongoose.model<WebhookEventRecord>(
  'PaymentWebhookEvent',
  webhookEventSchema,
  'payment_webhook_events',
);
