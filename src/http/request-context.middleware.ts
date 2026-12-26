import type { RequestHandler } from 'express';
import { logger } from '../lib/logger.js';
import { requestStorage, resolveRequestId } from '../lib/request-context.js';

/** Gives each request an id (X-Request-Id), keeps it in async context and logs one line when it finishes. */
export const requestContext: RequestHandler = (req, res, next) => {
  const requestId = resolveRequestId(req.get('x-request-id'));
  res.setHeader('X-Request-Id', requestId);
  res.locals.requestId = requestId;
  const started = process.hrtime.bigint();
  // Read now: a router mounted at /graphql shortens req.path to "/" for its handlers.
  const path = req.path;

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    // Path only, never the query string (it could carry codes or phone numbers).
    logger.info(
      { requestId, method: req.method, path, status: res.statusCode, ms: Math.round(ms) },
      'request',
    );
  });

  requestStorage.run({ requestId }, next);
};
