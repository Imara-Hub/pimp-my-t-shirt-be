import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/http/app.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';
import { gql } from './helpers/graphql.js';

const app = createApp();

describe('health with the database up', () => {
  beforeAll(connectTestDb);
  afterAll(disconnectTestDb);

  it('GET /health returns 200 ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', db: 'up' });
    const body = res.body as { uptimeSeconds: unknown; time: string };
    expect(typeof body.uptimeSeconds).toBe('number');
    expect(new Date(body.time).toString()).not.toBe('Invalid Date');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('every response carries an X-Request-Id', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('reuses a well-formed incoming X-Request-Id and replaces a malformed one', async () => {
    const good = await request(app).get('/health').set('X-Request-Id', 'abc12345-test');
    expect(good.headers['x-request-id']).toBe('abc12345-test');
    const bad = await request(app).get('/health').set('X-Request-Id', 'bad id <script>');
    expect(bad.headers['x-request-id']).not.toBe('bad id <script>');
  });

  it('health query returns OK / UP', async () => {
    const res = await gql<{ health: { status: string; db: string; time: string } }>(
      app,
      '{ health { status db uptimeSeconds time } }',
    );
    expect(res.status).toBe(200);
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.health).toMatchObject({ status: 'OK', db: 'UP' });
  });
});

describe('health with the database down', () => {
  it('GET /health returns 503 and the query reports DOWN', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'error', db: 'down' });

    const q = await gql<{ health: { status: string; db: string } }>(
      app,
      '{ health { status db } }',
    );
    expect(q.body.data?.health).toEqual({ status: 'ERROR', db: 'DOWN' });
  });
});

describe('unknown routes', () => {
  it('return a 404 JSON error with a stable code', async () => {
    const res = await request(app).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
        requestId: res.headers['x-request-id'],
      },
    });
  });
});
