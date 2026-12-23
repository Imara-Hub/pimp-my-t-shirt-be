import mongoose, { type ClientSession } from 'mongoose';

/**
 * Runs `fn` inside a MongoDB transaction and returns its result.
 *
 * - Commits when `fn` resolves; aborts (rolls back every write) when it throws, and re-throws.
 * - The driver retries `fn` on transient errors, so `fn` must only do database work with `session`
 *   (no SMS, HTTP calls or other side effects; queue those in an outbox instead).
 * - Every read and write inside must pass `{ session }`, or it runs outside the transaction.
 */
export async function withTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => fn(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      readPreference: 'primary',
    });
  } finally {
    await session.endSession();
  }
}
