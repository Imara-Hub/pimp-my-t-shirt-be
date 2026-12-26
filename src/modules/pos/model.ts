import mongoose, { Schema } from 'mongoose';

/**
 * The catalogue sync's progress (one document, _id 'catalogue'): where the next read starts, the last
 * result, and a lease so only one server syncs at a time.
 */
export interface PosSyncStateRecord {
  _id: 'catalogue';
  /** The next read asks for what changed since then; null reads everything. */
  since: Date | null;
  lastSyncedAt: Date | null;
  lastAttemptAt: Date | null;
  /** Why the last attempt failed (no key, no secrets); null after a good sync. */
  lastError: string | null;
  /** A server is syncing until then. */
  leaseUntil: Date | null;
}

const syncStateSchema = new Schema<PosSyncStateRecord>(
  {
    _id: { type: String, required: true },
    since: { type: Date, default: null },
    lastSyncedAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
  },
  { versionKey: false },
);

export const PosSyncStateModel = mongoose.model<PosSyncStateRecord>(
  'PosSyncState',
  syncStateSchema,
  'pos_sync_state',
);

export const PosCallStatus = { PENDING: 'PENDING', DONE: 'DONE', FAILED: 'FAILED' } as const;
export type PosCallStatus = (typeof PosCallStatus)[keyof typeof PosCallStatus];

/**
 * A later step of a POS hold (confirm, sell, release, return), written in the same transaction as the
 * online change and sent by the pos-calls job, in order per hold, with retries while the POS is down.
 * FAILED only when the POS said no (e.g. no stock to take an expired hold again): staff must look.
 */
export interface PosCallRecord {
  _id: mongoose.Types.ObjectId;
  requestId: string;
  op: 'CONFIRM' | 'SELL' | 'RELEASE' | 'RETURN';
  /** RETURN only: one id per restock, and its lines by POS SKU. */
  returnId: string;
  lines: { sku: string; quantity: number }[];
  /** For staff and logs, e.g. the order number. */
  reference: string;
  status: PosCallStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastError: string | null;
  doneAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const posCallSchema = new Schema<PosCallRecord>(
  {
    requestId: { type: String, required: true },
    op: { type: String, enum: ['CONFIRM', 'SELL', 'RELEASE', 'RETURN'], required: true },
    returnId: { type: String, default: '' },
    lines: {
      type: [{ _id: false, sku: String, quantity: Number }],
      default: [],
    },
    reference: { type: String, default: '' },
    status: { type: String, enum: Object.values(PosCallStatus), default: PosCallStatus.PENDING },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    lastError: { type: String, default: null },
    doneAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
// Each step once per hold (and each return once).
posCallSchema.index({ requestId: 1, op: 1, returnId: 1 }, { unique: true });
// The job: due calls, oldest first.
posCallSchema.index({ status: 1, nextAttemptAt: 1 });
// Earlier steps of the same hold go first.
posCallSchema.index({ requestId: 1, createdAt: 1 });

export const PosCallModel = mongoose.model<PosCallRecord>('PosCall', posCallSchema, 'pos_calls');
