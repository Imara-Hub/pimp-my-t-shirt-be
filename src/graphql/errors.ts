import { GraphQLError } from 'graphql';
import { ErrorCode } from '../shared/error-codes.js';
import { logger } from '../lib/logger.js';
import type { GraphQLContext } from './context.js';

/**
 * An expected, client-facing error with a stable code. Throw this from services; anything else that
 * escapes a resolver is treated as a bug and masked as INTERNAL_ERROR.
 */
export class AppError extends GraphQLError {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ?? code, { extensions: { code, ...(details ? { details } : {}) } });
    this.code = code;
    this.name = 'AppError';
  }
}

/** NOT_FOUND for `what` (e.g. "Variant not found"). */
export const notFound = (what: string): AppError =>
  new AppError(ErrorCode.NOT_FOUND, `${what} not found`);

/** Yoga's maskError hook: passes through expected errors and hides everything else. */
export function maskError(
  error: unknown,
  _message: string,
  _isDev?: boolean,
  context?: unknown,
): Error {
  const requestId = (context as Partial<GraphQLContext> | undefined)?.requestId;

  if (error instanceof GraphQLError) {
    const original = error.originalError;
    // Our own AppError, thrown in a resolver (wrapped by graphql-js) or directly.
    if (error instanceof AppError || original instanceof AppError) {
      return original instanceof AppError ? withPath(original, error) : error;
    }
    // Parse / validation / variable errors from graphql-js and Yoga: no original error, safe to show.
    if (!original || original instanceof GraphQLError) {
      return withCode(error, original instanceof GraphQLError ? original : undefined);
    }
  }

  logger.error({ err: error, requestId }, 'unexpected error in GraphQL operation');
  return new GraphQLError('Internal server error', {
    extensions: { code: ErrorCode.INTERNAL_ERROR, ...(requestId ? { requestId } : {}) },
  });
}

function withPath(appError: AppError, located: GraphQLError): GraphQLError {
  return new GraphQLError(appError.message, {
    nodes: located.nodes,
    path: located.path,
    extensions: appError.extensions,
  });
}

function withCode(error: GraphQLError, inner?: GraphQLError): GraphQLError {
  const existing = error.extensions.code ?? inner?.extensions.code;
  if (typeof existing === 'string') return error;
  return new GraphQLError(error.message, {
    nodes: error.nodes,
    source: error.source,
    positions: error.positions,
    path: error.path,
    extensions: { ...error.extensions, code: ErrorCode.GRAPHQL_VALIDATION_FAILED },
  });
}
