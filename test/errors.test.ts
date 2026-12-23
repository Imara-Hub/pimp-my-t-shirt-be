import type { IResolvers } from '@graphql-tools/utils';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { baseResolvers } from '../src/graphql/base.resolvers.js';
import { buildContext } from '../src/graphql/context.js';
import { AppError } from '../src/graphql/errors.js';
import { buildSchema, loadTypeDefs } from '../src/graphql/schema.js';
import { createApp } from '../src/http/app.js';
import { logger } from '../src/lib/logger.js';
import { gql } from './helpers/graphql.js';

const schema = buildSchema({
  typeDefs: [
    ...loadTypeDefs(),
    `extend type Query {
      expected: String @public
      unexpected: String @public
      partial: [String] @public
    }`,
  ],
  resolvers: [
    baseResolvers as IResolvers,
    {
      Query: {
        expected: () => {
          throw new AppError('NOT_FOUND', 'Thing not found', { id: 'x1' });
        },
        unexpected: () => {
          throw new Error('db password is hunter2');
        },
      },
    },
  ],
});
const app = createApp({ schema });

describe('GraphQL error format', () => {
  it('AppError keeps its stable code, message, details and path', async () => {
    const res = await gql(app, '{ expected }');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ expected: null });
    expect(res.body.errors?.[0]).toMatchObject({
      message: 'Thing not found',
      path: ['expected'],
      extensions: { code: 'NOT_FOUND', details: { id: 'x1' } },
    });
  });

  it('the context has no `log`, so Yoga does not log expected client errors through pino', async () => {
    expect('log' in (await buildContext())).toBe(false);
  });

  it('expected errors are not logged as errors; unexpected ones are logged once', async () => {
    const error = vi.spyOn(logger, 'error');
    try {
      await gql(app, '{ expected }');
      expect(error).not.toHaveBeenCalled();
      await gql(app, '{ unexpected }');
      expect(error).toHaveBeenCalledTimes(1);
    } finally {
      error.mockRestore();
    }
  });

  it('unexpected errors are masked as INTERNAL_ERROR with the request id and no internals', async () => {
    const res = await request(app)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({ query: '{ unexpected }' });
    const error = (
      res.body as { errors: { message: string; extensions: Record<string, unknown> }[] }
    ).errors[0]!;
    expect(error.message).toBe('Internal server error');
    expect(error.extensions.code).toBe('INTERNAL_ERROR');
    expect(error.extensions.requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('a syntax error returns GRAPHQL_PARSE_FAILED and no data', async () => {
    const res = await gql(app, '{ health { ');
    expect(res.body.data ?? null).toBeNull();
    expect(res.body.errors?.[0]?.extensions?.code).toBe('GRAPHQL_PARSE_FAILED');
  });

  it('an unknown field returns GRAPHQL_VALIDATION_FAILED and no data', async () => {
    const res = await gql(app, '{ doesNotExist }');
    expect(res.body.data ?? null).toBeNull();
    expect(res.body.errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
  });

  it('a missing query returns an error with a code', async () => {
    const res = await request(app)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({});
    const body = res.body as { errors?: { extensions?: { code?: unknown } }[] };
    expect(typeof body.errors?.[0]?.extensions?.code).toBe('string');
  });
});
