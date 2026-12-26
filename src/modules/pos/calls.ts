import type { ClientSession } from 'mongoose';
import { PosCallModel, PosCallStatus, type PosCallRecord } from './model.js';

/**
 * Queues a later step of a POS hold in the caller's transaction (so it is sent exactly when the
 * online change commits). Queuing the same step twice keeps one. The pos-calls job sends it.
 */
export async function queuePosCall(
  call: {
    requestId: string;
    op: PosCallRecord['op'];
    reference: string;
    returnId?: string;
    lines?: { sku: string; quantity: number }[];
  },
  session: ClientSession | null,
): Promise<void> {
  const now = new Date();
  await PosCallModel.updateOne(
    { requestId: call.requestId, op: call.op, returnId: call.returnId ?? '' },
    {
      $setOnInsert: {
        lines: call.lines ?? [],
        reference: call.reference.slice(0, 40),
        status: PosCallStatus.PENDING,
        attempts: 0,
        nextAttemptAt: now,
        lastError: null,
        doneAt: null,
      },
    },
    { upsert: true, session: session ?? undefined },
  );
}
