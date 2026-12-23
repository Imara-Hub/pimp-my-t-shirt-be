import mongoose, { Schema, type ClientSession } from 'mongoose';

interface LockDoc {
  _id: string;
  version: number;
}

const LockModel = mongoose.model<LockDoc>(
  'Lock',
  new Schema<LockDoc>(
    { _id: { type: String, required: true }, version: { type: Number, default: 0 } },
    {
      versionKey: false,
    },
  ),
  'locks',
);

/**
 * Writes a shared lock document inside a transaction. Two transactions that touch the same lock
 * conflict, so one of them is retried and sees the other's changes. Use it when a rule depends on
 * several documents (e.g. "at least one active OWNER") and plain snapshot reads would allow write skew.
 */
export async function touchLock(name: string, session: ClientSession): Promise<void> {
  await LockModel.updateOne({ _id: name }, { $inc: { version: 1 } }, { upsert: true, session });
}

/** Creates the locks collection up front: collections cannot always be created inside a transaction. */
export async function ensureLockCollection(): Promise<void> {
  await LockModel.createCollection();
}
