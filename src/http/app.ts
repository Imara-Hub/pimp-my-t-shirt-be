import cookieParser from 'cookie-parser';
import express, { type Express, type RequestHandler } from 'express';
import type { GraphQLSchema } from 'graphql';
import { getEnv } from '../config/env.js';
import { createYogaServer } from '../graphql/yoga.js';
import { createDevStorageRouter } from './dev-storage.router.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { healthHandler } from './health.js';
import { paymentWebhookHandler } from './payment-webhooks.js';
import { requestContext } from './request-context.middleware.js';
import { corsAllowlist, csrfGuard, securityHeaders } from './security.js';
import { createWebhooksRouter } from './webhooks.router.js';

export interface AppOptions {
  /** Webhook handlers by path, mounted under /webhooks with a raw body. */
  webhookHandlers?: Record<string, RequestHandler>;
  /** Overrides the GraphQL schema (tests only). */
  schema?: GraphQLSchema;
  /** Overrides the introspection switch (tests only; off in production). */
  introspection?: boolean;
}

export function createApp(options: AppOptions = {}): Express {
  const env = getEnv();
  const app = express();
  app.disable('x-powered-by');
  // Only the proxies we run may set X-Forwarded-For (rate limits use req.ip).
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(
    securityHeaders({
      production: env.NODE_ENV === 'production',
      graphiql: env.NODE_ENV === 'development',
    }),
  );

  app.use(requestContext);

  // Raw body for signature checks. Must stay before any JSON parser.
  app.use(
    '/webhooks',
    createWebhooksRouter({
      '/payments/:provider': paymentWebhookHandler,
      ...options.webhookHandlers,
    }),
  );

  app.get('/health', healthHandler);

  // Stand-in for S3 when STORAGE_DRIVER=local (never in production). Streams bodies itself.
  // CORS like a real bucket: the dashboard and storefront PUT files to it from the browser.
  if (env.STORAGE_DRIVER === 'local') {
    app.use(
      '/dev-storage',
      corsAllowlist(env.CORS_ORIGINS, ['GET', 'PUT', 'OPTIONS']),
      createDevStorageRouter(),
    );
  }

  // Reads the refresh cookie for /graphql. Does not touch the body.
  app.use(cookieParser());

  // Yoga parses its own request body.
  const yoga = createYogaServer(
    options.schema,
    options.introspection === undefined ? {} : { introspection: options.introspection },
  );
  const graphqlHandler: RequestHandler = (req, res) => yoga(req, res, { req, res });
  app.use(
    yoga.graphqlEndpoint,
    corsAllowlist(env.CORS_ORIGINS),
    csrfGuard(env.CORS_ORIGINS),
    graphqlHandler,
  );

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
