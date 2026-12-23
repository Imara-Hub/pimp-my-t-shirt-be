/** True for MongoDB's duplicate key error (a unique index refused the write). */
export function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 11000;
}

/**
 * For a duplicate key error, the collection and index that refused the write, read from the server's
 * message ("E11000 duplicate key error collection: db.variants index: sku_1 dup key: ..."). Null for
 * any other error.
 */
export function duplicateKeyOn(err: unknown): { collection: string; index: string } | null {
  if (!isDuplicateKeyError(err)) return null;
  const raw = (err as { message?: unknown }).message;
  const message = typeof raw === 'string' ? raw : '';
  const match = /collection: [^.\s]+\.(\S+) index: (\S+)/.exec(message);
  return match ? { collection: match[1]!, index: match[2]! } : null;
}
