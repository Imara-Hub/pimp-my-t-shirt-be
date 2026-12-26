import { randomBytes } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import { posConnected } from '../../lib/pos-link.js';
import { withTransaction } from '../../lib/transactions.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { VariantModel, type VariantRecord } from '../catalogue/model.js';
import { getSettings } from '../settings/service.js';
import { applyPosNumbers } from '../stock/service.js';
import { queuePosCall } from './calls.js';
import {
  posHold,
  posHoldStep,
  PosRefusedError,
  PosUnavailableError,
  type PosHoldAnswer,
  type PosLine,
} from './client.js';

/** The POS hold outlives this shop's hold by this much, so this shop always lets go first. */
const POS_HOLD_MARGIN_MINUTES = 5;

interface HoldLine {
  variantId: Types.ObjectId | string;
  quantity: number;
}

/** The POS lines (by POS SKU) of `lines`, and the variant here of each POS SKU; null if none. */
async function posLinesOf(
  lines: readonly HoldLine[],
): Promise<{ lines: PosLine[]; variantOf: Map<string, string> } | null> {
  if (!posConnected() || lines.length === 0) return null;
  const variants = await VariantModel.find(
    { _id: { $in: lines.map((l) => new Types.ObjectId(l.variantId)) }, posSku: { $ne: null } },
    { posSku: 1 },
  ).lean<Pick<VariantRecord, '_id' | 'posSku'>[]>();
  if (variants.length === 0) return null;
  const skuOf = new Map(variants.map((v) => [v._id.toHexString(), v.posSku!]));
  const totals = new Map<string, number>();
  const variantOf = new Map<string, string>();
  for (const line of lines) {
    const id = line.variantId.toString();
    const sku = skuOf.get(id);
    if (!sku) continue;
    totals.set(sku, (totals.get(sku) ?? 0) + line.quantity);
    variantOf.set(sku, id);
  }
  const posLines = [...totals]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sku, quantity]) => ({ sku, quantity }));
  return { lines: posLines, variantOf };
}

/** Applies the stock in a POS answer (newer numbers only). */
export async function applyHoldAnswer(answer: PosHoldAnswer | null): Promise<void> {
  if (!answer?.variants.length) return;
  await withTransaction(async (session) => {
    for (const stock of answer.variants) await applyPosNumbers(stock, session);
  });
}

/** Gives a hold back at once; if the POS cannot be reached, the pos-calls job does it later. */
async function giveBack(requestId: string, reference: string): Promise<void> {
  try {
    await applyHoldAnswer(await posHoldStep('RELEASE', requestId));
  } catch (err) {
    logger.warn({ err, requestId }, 'POS hold not given back yet: queued');
    await queuePosCall({ requestId, op: 'RELEASE', reference }, null).catch((queueErr: unknown) =>
      // The POS lets the hold go by itself when it expires.
      logger.error({ err: queueErr, requestId }, 'POS hold release could not be queued'),
    );
  }
}

/** What a buyer sees when the POS says no, or cannot be asked. */
function holdError(err: unknown, variantOf: Map<string, string>): unknown {
  if (err instanceof PosRefusedError) {
    return new AppError(ErrorCode.OUT_OF_STOCK, 'Not enough stock', {
      variantId: (err.sku && variantOf.get(err.sku)) ?? null,
    });
  }
  if (err instanceof PosUnavailableError) {
    logger.warn({ reason: err.reason }, 'POS not reachable: checkout paused');
    return new AppError(
      ErrorCode.POS_UNAVAILABLE,
      'The shop cannot take orders right now: try again',
      {
        reason: err.reason,
      },
    );
  }
  return err;
}

/**
 * Takes stock in the POS for `lines` (outside any transaction: an HTTP call must not be repeated by a
 * transaction retry), then runs `work` in a transaction with the POS's answer, to pass to reserveStock.
 * The hold is given back when `work` throws or `kept(result)` is false. Without POS stock in `lines`
 * (or without the POS), `work` gets null. OUT_OF_STOCK when the POS is short; POS_UNAVAILABLE when it
 * cannot be reached (nothing is sold from this shop's copy then).
 */
export async function withPosHold<T>(
  hold: { lines: readonly HoldLine[]; reference: string; prefix: string },
  work: (session: ClientSession, posHold: PosHoldAnswer | null) => Promise<T>,
  kept: (result: T) => boolean = () => true,
): Promise<T> {
  const pos = await posLinesOf(hold.lines);
  if (!pos) return withTransaction((session) => work(session, null));
  const requestId = `${hold.prefix}-${randomBytes(8).toString('hex')}`;
  const holdMinutes = Math.min(
    120,
    Math.max(5, (await getSettings()).holdMinutes + POS_HOLD_MARGIN_MINUTES),
  );
  let answer: PosHoldAnswer;
  try {
    answer = await posHold({ requestId, reference: hold.reference, lines: pos.lines, holdMinutes });
  } catch (err) {
    // No answer (e.g. a timeout) does not mean nothing was held: the POS may have taken the hold and
    // its answer got lost. Give it back (the POS answers "nothing held" if it never got it), so the
    // till is not blocked until the hold expires.
    if (err instanceof PosUnavailableError) await giveBack(requestId, hold.reference);
    throw holdError(err, pos.variantOf);
  }
  let result: T;
  try {
    result = await withTransaction((session) => work(session, answer));
  } catch (err) {
    await giveBack(requestId, hold.reference);
    throw err;
  }
  if (!kept(result)) await giveBack(requestId, hold.reference);
  return result;
}
