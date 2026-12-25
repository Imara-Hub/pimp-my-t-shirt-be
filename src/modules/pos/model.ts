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
