import express, { Router, type RequestHandler } from 'express';

/**
 * Webhook routes. They receive the body as a raw Buffer (req.body) so provider signatures can be checked
 * against the exact bytes. This router is mounted before any JSON parser. Routes are added by Feature 11.
 */
export function createWebhooksRouter(handlers: Record<string, RequestHandler> = {}): Router {
  const router = Router();
  router.use(express.raw({ type: () => true, limit: '1mb' }));
  for (const [path, handler] of Object.entries(handlers)) {
    router.post(path, handler);
  }
  return router;
}
