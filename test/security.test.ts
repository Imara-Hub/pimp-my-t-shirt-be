import { buildSchema, parse } from 'graphql';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { costOf, depthOf } from '../src/graphql/limits.js';
import { createApp } from '../src/http/app.js';
import { GRAPHQL_MAX_TOKENS } from '../src/shared/security.js';
import { connectTestDb, disconnectTestDb } from './helpers/db.js';

const ALLOWED = 'http://localhost:3000';
const EVIL = 'https://evil.example';
const app = createApp();

beforeAll(connectTestDb);
afterAll(disconnectTestDb);

interface Body {
  data?: Record<string, { queryType?: { name: string } } | string> | null;
  errors?: { message: string; extensions: { code: string; details?: unknown } }[];
}
const bodyOf = (res: request.Response) => res.body as Body;
const errorOf = (res: request.Response) => bodyOf(res).errors![0]!;

const post = (body: object) =>
  request(app).post('/graphql').set('Content-Type', 'application/json').send(body);

// --- headers ------------------------------------------------------------------------------------

describe('security headers', () => {
  it('every response forbids sniffing, framing and loading anything; no HSTS outside production', async () => {
    for (const res of [
      await request(app).get('/health'),
      await post({ query: '{ __typename }' }),
    ]) {
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['strict-transport-security']).toBeUndefined();
      expect(res.headers['x-powered-by']).toBeUndefined();
    }
  });
});

describe('request log', () => {
  it('logs the full path of GraphQL requests, never the query string', async () => {
    const { logger } = await import('../src/lib/logger.js');
    const lines: unknown[] = [];
    const spy = vi.spyOn(logger, 'info').mockImplementation((obj: unknown) => {
      lines.push(obj);
    });
    try {
      await post({ query: '{ __typename }' });
      await request(app).get('/health?phone=0712345678');
    } finally {
      spy.mockRestore();
    }
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'POST', path: '/graphql', status: 200 }),
        expect.objectContaining({ method: 'GET', path: '/health' }),
      ]),
    );
    expect(JSON.stringify(lines)).not.toContain('0712345678');
  });
});

// --- CORS ---------------------------------------------------------------------------------------

describe('CORS allowlist', () => {
  it('an allowed origin passes the preflight, with credentials', async () => {
    const res = await request(app)
      .options('/graphql')
      .set('Origin', ALLOWED)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type, authorization');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-allow-headers']).toContain('authorization');
  });

  it('any other origin is refused and gets no CORS headers', async () => {
    const pre = await request(app)
      .options('/graphql')
      .set('Origin', EVIL)
      .set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBe(403);
    expect(pre.headers['access-control-allow-origin']).toBeUndefined();
    const res = await post({ query: '{ __typename }' }).set('Origin', EVIL);
    // Without the header the browser does not let the page read the answer.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    const ok = await post({ query: '{ __typename }' }).set('Origin', ALLOWED);
    expect(ok.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(ok.headers.vary).toMatch(/Origin/);
  });
});

// --- CSRF ---------------------------------------------------------------------------------------

describe('CSRF protection for the refresh cookie', () => {
  const REFRESH = { query: 'mutation { refreshSession { accessToken } }' };

  it('the cookie from another site is refused before GraphQL runs', async () => {
    const res = await post(REFRESH).set('Origin', EVIL).set('Cookie', 'pmt_rt=stolen');
    expect(res.status).toBe(403);
    expect(errorOf(res).extensions.code).toBe('CSRF_REJECTED');
  });

  it('a form post (no preflight) with the cookie is refused, even without an Origin', async () => {
    const res = await request(app)
      .post('/graphql')
      .set('Cookie', 'pmt_rt=stolen')
      .field('query', REFRESH.query);
    expect(res.status).toBe(403);
    expect(errorOf(res).extensions.code).toBe('CSRF_REJECTED');
  });

  it('allowed origins and clients without an Origin (Postman, servers) pass', async () => {
    for (const req of [
      post(REFRESH).set('Origin', ALLOWED).set('Cookie', 'pmt_rt=unknown'),
      post(REFRESH).set('Cookie', 'pmt_rt=unknown'),
    ]) {
      const res = await req;
      expect(res.status).toBe(200);
      // GraphQL ran: an unknown refresh token is refused there.
      expect(errorOf(res).extensions.code).not.toBe('CSRF_REJECTED');
    }
  });

  it('requests without the cookie are not affected', async () => {
    const res = await post({ query: '{ __typename }' }).set('Origin', EVIL);
    expect(res.status).toBe(200);
    expect(bodyOf(res).data).toEqual({ __typename: 'Query' });
  });
});

// --- GraphQL limits -----------------------------------------------------------------------------

const schema = buildSchema(`
  type Node { id: ID! child: Node list(first: Int): [Node!]! }
  type Query { node: Node }
`);
const fragmentsOf = (doc: ReturnType<typeof parse>) =>
  new Map(
    doc.definitions.flatMap((d) => (d.kind === 'FragmentDefinition' ? [[d.name.value, d]] : [])),
  );
const measure = (query: string) => {
  const doc = parse(query);
  const op = doc.definitions.find((d) => d.kind === 'OperationDefinition')!;
  const fragments = fragmentsOf(doc);
  return { depth: depthOf(op.selectionSet, fragments), cost: costOf(op.selectionSet, fragments) };
};
const nested = (levels: number) =>
  `{ ${'node { child { '.repeat(1)}${'child { '.repeat(levels - 3)}id${' }'.repeat(levels - 1)} }`;

describe('GraphQL limits', () => {
  it('depth and cost follow fragments and page sizes', () => {
    expect(measure('{ node { id child { id } } }')).toEqual({ depth: 3, cost: 4 });
    expect(measure('{ node { list(first: 10) { id } } }')).toEqual({ depth: 3, cost: 12 });
    // A variable page size counts as the largest page (100).
    expect(measure('query Q($n: Int) { node { list(first: $n) { id child { id } } } }').cost).toBe(
      1 + 1 + 100 * 3,
    );
    expect(
      measure('{ node { ...F } } fragment F on Node { child { ... on Node { id } } }'),
    ).toEqual({ depth: 3, cost: 3 });
    expect(measure('{ __typename node { __typename id } }')).toEqual({ depth: 2, cost: 2 });
    expect(measure(nested(12)).depth).toBe(12);
  });

  it('a too deep or too costly query is refused before it runs', async () => {
    const limited = createApp({ schema });
    const deep = await request(limited)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({ query: nested(13) });
    expect(errorOf(deep).extensions).toMatchObject({
      code: 'QUERY_TOO_DEEP',
      details: { max: 12 },
    });
    const wide = await request(limited)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({ query: '{ node { list(first: 100) { list(first: 100) { id } } } }' });
    expect(errorOf(wide).extensions).toMatchObject({ code: 'QUERY_TOO_COMPLEX' });
    const fine = await request(limited)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({ query: nested(12) });
    expect(bodyOf(fine).errors).toBeUndefined();
  });

  it('a document with too many tokens is not parsed', async () => {
    const query = `{ ${'__typename '.repeat(GRAPHQL_MAX_TOKENS)}}`;
    const res = await post({ query });
    expect(errorOf(res).message).toMatch(/tokens/);
  });

  it('introspection can be switched off (it is off in production)', async () => {
    const closed = createApp({ introspection: false });
    const res = await request(closed)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send({ query: '{ __schema { queryType { name } } }' });
    expect(errorOf(res).message).toMatch(/introspection/i);
    expect(bodyOf(res).data).toBeUndefined();
    const open = await post({ query: '{ __schema { queryType { name } } }' });
    expect((bodyOf(open).data!.__schema as { queryType: { name: string } }).queryType.name).toBe(
      'Query',
    );
  });

  it('batched requests are refused (one operation per request)', async () => {
    const res = await post([{ query: '{ __typename }' }, { query: '{ __typename }' }]);
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});
