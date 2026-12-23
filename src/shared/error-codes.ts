/**
 * Stable error codes returned to clients. The frontend translates these; never change an existing value.
 * Feature-specific codes (e.g. OUT_OF_STOCK) are added here by the feature that needs them.
 */
export const ErrorCode = {
  BAD_USER_INPUT: 'BAD_USER_INPUT',
  /** Malformed GraphQL HTTP request, e.g. no query string (set by Yoga). */
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  GRAPHQL_PARSE_FAILED: 'GRAPHQL_PARSE_FAILED',
  GRAPHQL_VALIDATION_FAILED: 'GRAPHQL_VALIDATION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',

  // Feature 2: admin login and staff
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_DISABLED: 'ACCOUNT_DISABLED',
  /** The access token has expired: call refreshSession and retry. */
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  /** Missing, unknown, expired or revoked refresh token: log in again. */
  REFRESH_TOKEN_INVALID: 'REFRESH_TOKEN_INVALID',
  /** An already-used refresh token was presented again; that whole login was ended. */
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
  PASSWORD_CHANGE_REQUIRED: 'PASSWORD_CHANGE_REQUIRED',
  WEAK_PASSWORD: 'WEAK_PASSWORD',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  /** The change would leave no active OWNER. */
  LAST_OWNER: 'LAST_OWNER',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
