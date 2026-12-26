import mongoose, { Schema, type Types } from 'mongoose';
import {
  NotificationChannel,
  NotificationStatus,
  type NotificationTemplate,
} from '../../shared/notifications.js';

/**
 * One message waiting to be sent, or sent. Written in the same transaction as the event it reports
 * (rule: a failed SMS never breaks an order; the job sends it later). `key` is unique: the same event
 * is never queued twice.
 */
export interface OutboxRecord {
  _id: Types.ObjectId;
  key: string;
  template: NotificationTemplate;
  channel: NotificationChannel;
  /** E.164 phone or email address. */
  to: string;
  subject: string | null;
  text: string;
  /** The order or variant it is about (staff view). */
  entityType: string;
  entityId: string;
  status: NotificationStatus;
  attempts: number;
  nextAttemptAt: Date;
  claimedUntil: Date | null;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const outboxSchema = new Schema<OutboxRecord>(
  {
    key: { type: String, required: true },
    template: { type: String, required: true },
    channel: { type: String, enum: Object.values(NotificationChannel), required: true },
    to: { type: String, required: true },
    subject: { type: String, default: null },
    text: { type: String, required: true },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    status: { type: String, enum: Object.values(NotificationStatus), required: true },
    attempts: { type: Number, required: true, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    claimedUntil: { type: Date, default: null },
    lastError: { type: String, default: null },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
outboxSchema.index({ key: 1 }, { unique: true });
// The sender job: due messages, oldest first.
outboxSchema.index({ status: 1, nextAttemptAt: 1 });
// Staff view: by status, newest first; and every message about one order.
outboxSchema.index({ status: 1, _id: -1 });
outboxSchema.index({ entityType: 1, entityId: 1, _id: -1 });

export const OutboxModel = mongoose.model<OutboxRecord>(
  'NotificationOutbox',
  outboxSchema,
  'notification_outbox',
);
