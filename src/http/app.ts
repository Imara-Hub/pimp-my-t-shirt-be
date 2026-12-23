import cookieParser from 'cookie-parser';
import express, { type Express, type RequestHandler } from 'express';
import type { GraphQLSchema } from 'graphql';
import { createYogaServer } from '../graphql/yoga.js';
import { errorHandler, notFoundHandler } from './errors.js';
import { healthHandler } from './health.js';
import { requestContext } from './request-context.middleware.js';
import { createWebhooksRouter } from './webhooks.router.js';

export interface AppOptions {
  /** Webhook handlers by path, mounted under /webhooks with a raw body. */
  webhookHandlers?: Record<string, RequestHandler>;
  /** Overrides the GraphQL schema (tests only). */
  schema?: GraphQLSchema;
}

export function createApp(options: AppOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestContext);

  // Raw body for signature checks. Must stay before any JSON parser.
  app.use('/webhooks', createWebhooksRouter(options.webhookHandlers));

  app.get('/health', healthHandler);

  // Reads the refresh cookie for /graphql. Does not touch the body.
  app.use(cookieParser());

  // Yoga parses its own request body.
  const yoga = createYogaServer(options.schema);
  const graphqlHandler: RequestHandler = (req, res) => yoga(req, res, { req, res });
  app.use(yoga.graphqlEndpoint, graphqlHandler);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
