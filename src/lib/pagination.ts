import { Types } from 'mongoose';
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
  if (!isObjectIdHex(hex)) {
    throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid cursor', {
      fields: { after: 'is not a valid cursor' },
    });
  }
  return new Types.ObjectId(hex);
}
