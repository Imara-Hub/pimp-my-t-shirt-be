import { AppError } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import { isDuplicateKeyError } from '../../lib/mongo-errors.js';
import { posConnected } from '../../lib/pos-link.js';
import { withTransaction } from '../../lib/transactions.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { ProductModel, type ProductRecord } from '../catalogue/model.js';
import { applyPosCategories } from '../catalogue/pos-category.js';
import {
  applyPosProduct,
  type PosProductData,
  type PosVariantData,
} from '../catalogue/pos-products.js';
import { fetchPosCatalogue, PosUnavailableError, type PosCatalogue } from './client.js';
import {
  PosCallModel,
  PosCallStatus,
  PosSyncStateModel,
  type PosSyncStateRecord,
} from './model.js';

const STATE_ID = 'catalogue';
/** A server holds the sync this long at most (a crashed one frees it then). */
const LEASE_MS = 2 * 60_000;
/**
 * The next read starts this long before the POS's `until`, so a change saved while the last read ran
 * is not missed. Reading a change twice is harmless: the sync only applies what differs.
 */
const OVERLAP_MS = 2 * 60_000;

export interface PosSyncResult {
  /** POS products read (changed ones, or all on a full read). */
  products: number;
  variants: number;
  /** Online products made from new POS products (drafts). */
  created: number;
  /** Not made yet: the POS has no price for them. */
  skipped: number;
  /** Products whose update failed (logged); they are read again next time. */
  failed: number;
}

/** Takes the sync lease, or null when another server is syncing. */
async function claimLease(now: Date): Promise<PosSyncStateRecord | null> {
  try {
    return await PosSyncStateModel.findOneAndUpdate(
      { _id: STATE_ID, $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }] },
      { $set: { leaseUntil: new Date(now.getTime() + LEASE_MS) } },
      { upsert: true, returnDocument: 'after' },
    ).lean<PosSyncStateRecord>();
  } catch (err) {
    // The state exists and is leased: the upsert's insert hit the _id.
    if (isDuplicateKeyError(err)) return null;
    throw err;
  }
}

/** The POS product of variants that changed alone, rebuilt from what the last sync stored. */
const fromLink = (p: ProductRecord): PosProductData => ({
  id: p.pos!.productId,
  code: p.pos!.code,
  name: p.pos!.name,
  type: p.pos!.type,
  categoryId: p.pos!.categoryId ?? null,
  // Not read with the variants: the product's colours are left as they are.
  colours: null,
  price: p.pos!.price,
  cost: p.cost ?? 0,
  active: p.pos!.active,
});

/**
 * Applies one read of the POS catalogue, one product per transaction (with its printed designs). A
 * product that fails is logged and left for the next read. `complete` is false when a variant
 * belongs to a POS product this shop has never seen, so the next read must be a full one.
 */
async function applyCatalogue(
  catalogue: PosCatalogue,
  now: Date,
): Promise<{ result: PosSyncResult; complete: boolean }> {
  const variantsOf = new Map<string, PosVariantData[]>();
  for (const v of catalogue.variants) {
    variantsOf.set(v.productId, [...(variantsOf.get(v.productId) ?? []), v]);
  }
  const products = new Map(catalogue.products.map((p) => [p.id, p]));
  const onlyVariants = [...variantsOf.keys()].filter((id) => !products.has(id));
  let complete = true;
  if (onlyVariants.length) {
    const linked = await ProductModel.find({ 'pos.productId': { $in: onlyVariants } }).lean<
      ProductRecord[]
    >();
    for (const p of linked) products.set(p.pos!.productId, fromLink(p));
    complete = linked.length === onlyVariants.length;
  }

  // Categories first: each product goes in the online category of its POS category.
  await withTransaction((session) => applyPosCategories(catalogue.categories, session));

  const result: PosSyncResult = {
    products: catalogue.products.length,
    variants: catalogue.variants.length,
    created: 0,
    skipped: 0,
    failed: 0,
  };
  for (const pos of products.values()) {
    try {
      const applied = await withTransaction((session) =>
        applyPosProduct(pos, variantsOf.get(pos.id) ?? [], session, now),
      );
      if (applied.created) result.created += 1;
      if (applied.skipped) result.skipped += 1;
    } catch (err) {
      result.failed += 1;
      logger.error({ err, posProduct: pos.code }, 'POS product could not be synced');
    }
  }
  return { result, complete };
}

/**
 * Reads what changed in the POS and applies it: products, colours, sizes, prices, cost and stock.
 * Only one server syncs at a time (a lease in pos_sync_state); null when the POS is not connected or
 * another server is syncing. Throws PosUnavailableError when the POS cannot be read: the shop keeps its
 * last copy, and the next run asks again from the same point.
 */
export async function syncFromPos(now = new Date()): Promise<PosSyncResult | null> {
  if (!posConnected()) return null;
  const state = await claimLease(now);
  if (!state) return null;
  try {
    const catalogue = await fetchPosCatalogue(state.since);
    const { result, complete } = await applyCatalogue(catalogue, now);
    // Failed products are read again: they are in the overlap only if they change, so a failure
    // keeps the starting point.
    const advance = complete && result.failed === 0;
    await PosSyncStateModel.updateOne(
      { _id: STATE_ID },
      {
        $set: {
          since: advance
            ? new Date(catalogue.until.getTime() - OVERLAP_MS)
            : complete
              ? state.since
              : null,
          lastSyncedAt: now,
          lastAttemptAt: now,
          lastError: result.failed ? `${result.failed} product(s) could not be synced` : null,
          leaseUntil: null,
        },
      },
    );
    return result;
  } catch (err) {
    await PosSyncStateModel.updateOne(
      { _id: STATE_ID },
      {
        $set: {
          lastAttemptAt: now,
          lastError: err instanceof Error ? err.message.slice(0, 300) : 'failed',
          leaseUntil: null,
        },
      },
    );
    throw err;
  }
}

/** For the scheduler: a POS that is down is a warning (the shop keeps working), not a job failure. */
export async function runPosSyncJob(): Promise<PosSyncResult | null> {
  try {
    return await syncFromPos();
  } catch (err) {
    if (!(err instanceof PosUnavailableError)) throw err;
    logger.warn({ reason: err.reason }, 'POS not reachable: the shop keeps its last copy');
    return null;
  }
}

export interface PosSyncStatus {
  connected: boolean;
  lastSyncedAt: Date | null;
  lastAttemptAt: Date | null;
  lastError: string | null;
  linkedProducts: number;
  pendingCalls: number;
  failedCalls: number;
}

export async function posSyncStatus(): Promise<PosSyncStatus> {
  const [state, linkedProducts, pendingCalls, failedCalls] = await Promise.all([
    PosSyncStateModel.findById(STATE_ID).lean<PosSyncStateRecord>(),
    ProductModel.countDocuments({ 'pos.productId': { $type: 'string' } }),
    PosCallModel.countDocuments({ status: PosCallStatus.PENDING }),
    PosCallModel.countDocuments({ status: PosCallStatus.FAILED }),
  ]);
  return {
    connected: posConnected(),
    lastSyncedAt: state?.lastSyncedAt ?? null,
    lastAttemptAt: state?.lastAttemptAt ?? null,
    lastError: state?.lastError ?? null,
    linkedProducts,
    pendingCalls,
    failedCalls,
  };
}

/**
 * Staff "sync now". POS_UNAVAILABLE (details.reason) when it is not connected or cannot be read; the
 * result is null when another server was syncing at that moment.
 */
export async function syncFromPosNow(): Promise<{
  result: PosSyncResult | null;
  status: PosSyncStatus;
}> {
  if (!posConnected()) {
    throw new AppError(ErrorCode.POS_UNAVAILABLE, 'The POS is not connected (POS_API_URL)', {
      reason: 'NOT_CONFIGURED',
    });
  }
  try {
    const result = await syncFromPos();
    return { result, status: await posSyncStatus() };
  } catch (err) {
    if (err instanceof PosUnavailableError) {
      throw new AppError(ErrorCode.POS_UNAVAILABLE, 'The POS could not be read', {
        reason: err.reason,
      });
    }
    throw err;
  }
}
