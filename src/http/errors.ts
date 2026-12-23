import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ErrorCode } from '../shared/error-codes.js';
import { logger } from '../lib/logger.js';
import { currentRequestId } from '../lib/request-context.js';

/** Non-GraphQL error body: { error: { code, message, requestId } }. */
export function errorBody(code: ErrorCode, message: string) {
  return { error: { code, message, requestId: currentRequestId() ?? null } };
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody(ErrorCode.NOT_FOUND, 'Route not found'));
};

export const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  const type = (err as { type?: string } | null)?.type;
  if (type === 'entity.too.large') {
    res.status(413).json(errorBody(ErrorCode.PAYLOAD_TOO_LARGE, 'Request body is too large'));
    return;
  }
  logger.error({ err, requestId: currentRequestId() }, 'unhandled HTTP error');
  res.status(500).json(errorBody(ErrorCode.INTERNAL_ERROR, 'Internal server error'));
};
