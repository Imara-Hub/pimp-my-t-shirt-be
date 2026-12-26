import { Types, type Model } from 'mongoose';
import { AppError } from '../graphql/errors.js';
import { ErrorCode } from '../shared/error-codes.js';
import { isObjectIdHex } from '../shared/schemas.js';

/** Relay-style connection returned by list queries (rule 17: cursor pagination). */
export interface Connection<T> {
  edges: { cursor: string; node: T }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

export function encodeCursor(id: Types.ObjectId): string {
  return Buffer.from(id.toHexString(), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): Types.ObjectId {
  const hex = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isObjectIdHex(hex)) throw invalidCursor();
  return new Types.ObjectId(hex);
}

/** Filter for "items after this cursor" in a newest-first (_id descending) list. */
export function afterCursorFilter(after: string | null | undefined): {
  _id?: { $lt: Types.ObjectId };
} {
  return after ? { _id: { $lt: decodeCursor(after) } } : {};
}

/**
 * Builds a connection from rows fetched newest first with `limit(first + 1)`: the extra row only
 * tells whether there is another page.
 */
export function toConnection<T extends { _id: Types.ObjectId }>(
  rows: T[],
  first: number,
): Connection<T> {
  const page = rows.slice(0, first);
  return {
    edges: page.map((node) => ({ cursor: encodeCursor(node._id), node })),
    pageInfo: {
      hasNextPage: rows.length > first,
      endCursor: page.length ? encodeCursor(page[page.length - 1]!._id) : null,
    },
  };
}

/**
 * One page of a newest-first list (`_id` descending): the documents matching `filter`, after the
 * cursor. `filter` must not set `_id` (the cursor does).
 */
export async function newestFirst<T extends { _id: Types.ObjectId }>(
  model: Model<T>,
  filter: Record<string, unknown>,
  args: { first: number; after?: string | null },
): Promise<Connection<T>> {
  const rows = await model
    .find({ ...filter, ...afterCursorFilter(args.after) } as Parameters<Model<T>['find']>[0])
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<T[]>();
  return toConnection(rows, args.first);
}

/** A value a list can be sorted by, besides _id. */
export type SortValue = number | string | Date;

export interface KeysetSort {
  /** Document path of the sort value, e.g. "minPrice" or "name.sw". */
  field: string;
  direction: 1 | -1;
}

function invalidCursor(): AppError {
  return new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid cursor', {
    fields: { after: 'is not a valid cursor' },
  });
}

/** Cursor for a list sorted by (value, _id). It also names the sort, so it cannot be reused with another. */
export function encodeKeysetCursor(sortKey: string, value: SortValue, id: Types.ObjectId): string {
  const v = value instanceof Date ? { d: value.toISOString() } : { v: value };
  return Buffer.from(JSON.stringify({ k: sortKey, ...v, id: id.toHexString() }), 'utf8').toString(
    'base64url',
  );
}

export function decodeKeysetCursor(
  sortKey: string,
  cursor: string,
): { value: SortValue; id: Types.ObjectId } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalidCursor();
  }
  const c = parsed as { k?: unknown; v?: unknown; d?: unknown; id?: unknown } | null;
  if (!c || c.k !== sortKey || typeof c.id !== 'string' || !isObjectIdHex(c.id)) {
    throw invalidCursor();
  }
  let value: SortValue;
  if (typeof c.d === 'string' && !Number.isNaN(Date.parse(c.d))) value = new Date(c.d);
  else if (typeof c.v === 'number' || typeof c.v === 'string') value = c.v;
  else throw invalidCursor();
  return { value, id: new Types.ObjectId(c.id) };
}

/** Filter for "after this cursor" in a list sorted by (field, _id) in `direction`. */
export function keysetAfterFilter(
  sort: KeysetSort,
  sortKey: string,
  after: string | null | undefined,
): Record<string, unknown> {
  if (!after) return {};
  const { value, id } = decodeKeysetCursor(sortKey, after);
  const op = sort.direction === 1 ? '$gt' : '$lt';
  return { $or: [{ [sort.field]: { [op]: value } }, { [sort.field]: value, _id: { [op]: id } }] };
}

/** The Mongo sort for a keyset list: the field, then _id in the same direction. */
export function keysetSortSpec(sort: KeysetSort): Record<string, 1 | -1> {
  return { [sort.field]: sort.direction, _id: sort.direction };
}

/** Like toConnection, for a list sorted by (value, _id). */
export function toKeysetConnection<T extends { _id: Types.ObjectId }>(
  rows: T[],
  first: number,
  sortKey: string,
  valueOf: (row: T) => SortValue,
): Connection<T> {
  const page = rows.slice(0, first);
  const cursorOf = (row: T) => encodeKeysetCursor(sortKey, valueOf(row), row._id);
  return {
    edges: page.map((node) => ({ cursor: cursorOf(node), node })),
    pageInfo: {
      hasNextPage: rows.length > first,
      endCursor: page.length ? cursorOf(page[page.length - 1]!) : null,
    },
  };
}
