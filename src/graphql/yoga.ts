import type { Request, Response } from 'express';
import {
  NoSchemaIntrospectionCustomRule,
  parse,
  type GraphQLSchema,
  type ParseOptions,
  type Source,
} from 'graphql';
import { createYoga, type Plugin } from 'graphql-yoga';
import { GRAPHQL_MAX_TOKENS } from '../shared/security.js';
import { getEnv } from '../config/env.js';
import { buildContext, type GraphQLContext } from './context.js';
import { maskError } from './errors.js';
import { costLimitRule, depthLimitRule } from './limits.js';
import { buildSchema } from './schema.js';

export interface ServerContext {
  req: Request;
  res: Response;
}

export interface YogaOptions {
  /** Defaults to off in production (rule: introspection off in production). */
  introspection?: boolean;
}

/** Depth, cost and size limits, and introspection off in production (Feature 18). */
function limitsPlugin(introspection: boolean): Plugin {
  return {
    onParse({ setParseFn }) {
      setParseFn((source: string | Source, options?: ParseOptions) =>
        parse(source, { ...options, maxTokens: GRAPHQL_MAX_TOKENS }),
      );
    },
    onValidate({ addValidationRule }) {
      addValidationRule(depthLimitRule());
      addValidationRule(costLimitRule());
      if (!introspection) addValidationRule(NoSchemaIntrospectionCustomRule);
    },
  };
}

export function createYogaServer(schema: GraphQLSchema = buildSchema(), options: YogaOptions = {}) {
  const env = getEnv();
  const introspection = options.introspection ?? env.NODE_ENV !== 'production';
  return createYoga<ServerContext, GraphQLContext>({
    schema,
    plugins: [limitsPlugin(introspection)],
    // CORS is the allowlist middleware in front (src/http/security.ts).
    cors: false,
    // One operation per request.
    batching: false,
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
