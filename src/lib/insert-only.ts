import type { Schema } from 'mongoose';

const BLOCKED = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
] as const;

/**
 * Makes a collection insert-only through the application, whatever the code path: every update,
 * replace and delete throws `makeError()`. Used for records that must never change once written
 * (audit log, stock movements). Database-user permissions are the second line (deployment guide).
 */
export function makeInsertOnly<T>(schema: Schema<T>, makeError: () => Error): void {
  for (const op of BLOCKED) {
    schema.pre(op, () => {
      throw makeError();
    });
  }
  schema.pre('bulkWrite', () => {
    throw makeError();
  });
  schema.pre('save', function () {
    if (!this.isNew) throw makeError();
  });
}
