import { createHash, randomBytes } from 'node:crypto';

/**
 * A random secret a client holds (refresh token, cart token, upload key). Only its sha256 is stored,
 * so a database leak gives no usable tokens. Unguessable: 32 bytes by default.
 */
export const newSecretToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

/** The stored form of a secret token, or of any value that must not be kept in clear (hex). */
export const sha256Hex = (value: string): string =>
  createHash('sha256').update(value).digest('hex');
