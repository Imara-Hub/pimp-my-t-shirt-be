import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import { gql } from './helpers/graphql.js';

describe('webhook routes', () => {
  let received: unknown;
  const app = createApp({
    webhookHandlers: {
      '/test': (req, res) => {
        received = req.body;
        res.status(204).end();
      },
    },
  });

  it('receive the exact raw bytes as a Buffer, even for JSON', async () => {
    // Odd spacing and key order on purpose: a re-serialised body would break signature checks.
    const raw = '{ "b":1,  "a" : "x" }';
    const res = await request(app)
      .post('/webhooks/test')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(res.status).toBe(204);
    expect(Buffer.isBuffer(received)).toBe(true);
    expect((received as Buffer).toString('utf8')).toBe(raw);
  });

  it('reject bodies over 1 MB with PAYLOAD_TOO_LARGE', async () => {
    const res = await request(app)
      .post('/webhooks/test')
      .set('Content-Type', 'application/json')
      .send('x'.repeat(1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect((res.body as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('do not affect GraphQL body parsing', async () => {
    const res = await gql(app, '{ __typename }');
    expect(res.body.data).toEqual({ __typename: 'Query' });
  });
});
