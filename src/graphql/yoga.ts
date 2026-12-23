import type { Request, Response } from 'express';
import type { GraphQLSchema } from 'graphql';
import { createYoga } from 'graphql-yoga';
import { getEnv } from '../config/env.js';
import { buildContext, type GraphQLContext } from './context.js';
import { maskError } from './errors.js';
import { buildSchema } from './schema.js';

export interface ServerContext {
  req: Request;
  res: Response;
}

export function createYogaServer(schema: GraphQLSchema = buildSchema()) {
  const env = getEnv();
  return createYoga<ServerContext, GraphQLContext>({
    schema,
    graphqlEndpoint: '/graphql',
    context: ({ req, res }) => {
      const requestId: unknown = res.locals.requestId;
      return buildContext({
        req,
        res,
        ...(typeof requestId === 'string' ? { requestId } : {}),
      });
    },
    maskedErrors: { maskError },
    // Errors are logged by maskError through pino; Yoga's own logger stays off.
    logging: false,
    // The Express middleware owns X-Request-Id; Yoga's own id would overwrite it.
    requestId: false,
    graphiql: env.NODE_ENV === 'development',
    landingPage: false,
  });
}
