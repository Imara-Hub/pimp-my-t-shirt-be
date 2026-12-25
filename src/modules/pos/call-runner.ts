import { logger } from '../../lib/logger.js';
import { posConnected } from '../../lib/pos-link.js';
import { posHoldStep, PosRefusedError } from './client.js';
import { applyHoldAnswer } from './holds.js';
import { PosCallModel, PosCallStatus, type PosCallRecord } from './model.js';

/** A claimed call is not picked by another server for this long (an answer takes 15 s at most). */
const CLAIM_MS = 60_000;
/** Waits after a failed try: 5 s, 10 s, 20 s ... at most 5 minutes. The POS may be down a while. */
const retryDelay = (attempts: number) =>
  Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));

/** Whether an earlier step of the same hold has not been sent yet (steps go in order). */
async function waitsForEarlier(call: PosCallRecord): Promise<boolean> {
  return (
    (await PosCallModel.exists({
      requestId: call.requestId,
      status: PosCallStatus.PENDING,
      // Queued in the same millisecond: the older id goes first.
      $or: [
        { createdAt: { $lt: call.createdAt } },
        { createdAt: call.createdAt, _id: { $lt: call._id } },
      ],
    })) !== null
  );
}

/**
 * The pos-calls job: sends due POS steps, oldest first and in order per hold, and copies the stock
 * in each answer. A POS that cannot be reached is tried again later (never given up); a step the POS
 * refuses is FAILED and logged as an error for staff (e.g. an expired hold whose shirts were sold at
 * the till before the order was confirmed). Safe on several servers: each call is claimed first.
 */
export async function sendPosCalls(
  now = new Date(),
  limit = 50,
): Promise<{ sent: number; failed: number }> {
  if (!posConnected()) return { sent: 0, failed: 0 };
  const due = await PosCallModel.find({
    status: PosCallStatus.PENDING,
    nextAttemptAt: { $lte: now },
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(limit)
    .lean<PosCallRecord[]>();
  let sent = 0;
  let failed = 0;
  for (const call of due) {
    if (await waitsForEarlier(call)) continue;
    const claimed = await PosCallModel.findOneAndUpdate(
      { _id: call._id, status: PosCallStatus.PENDING, nextAttemptAt: { $lte: now } },
      { $set: { nextAttemptAt: new Date(now.getTime() + CLAIM_MS) }, $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    ).lean<PosCallRecord>();
    if (!claimed) continue; // another server has it
    try {
      const answer = await posHoldStep(
        claimed.op,
        claimed.requestId,
        claimed.op === 'RETURN' ? { returnId: claimed.returnId, lines: claimed.lines } : undefined,
      );
      await applyHoldAnswer(answer);
      await PosCallModel.updateOne(
        { _id: claimed._id },
        { $set: { status: PosCallStatus.DONE, doneAt: new Date(), lastError: null } },
      );
      sent++;
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 300) : 'failed';
      if (err instanceof PosRefusedError) {
        failed++;
        await PosCallModel.updateOne(
          { _id: claimed._id },
          { $set: { status: PosCallStatus.FAILED, lastError: message } },
        );
        logger.error(
          { op: claimed.op, reference: claimed.reference, code: err.code },
          'The POS refused a step of an online order: staff must check its stock',
        );
      } else {
        await PosCallModel.updateOne(
          { _id: claimed._id },
          {
            $set: {
              lastError: message,
              nextAttemptAt: new Date(Date.now() + retryDelay(claimed.attempts)),
            },
          },
        );
      }
    }
  }
  return { sent, failed };
}
