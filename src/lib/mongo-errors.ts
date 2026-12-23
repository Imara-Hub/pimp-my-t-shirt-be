/** True for MongoDB's duplicate key error (a unique index refused the write). */
export function isDuplicateKeyError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 11000;
}
