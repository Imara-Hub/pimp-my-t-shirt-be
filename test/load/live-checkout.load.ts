/**
 * `yarn test:load`: load test of the TikTok live checkout (Feature 18). Not part of `yarn test`.
 *
 * A real HTTP server on an in-memory replica set. BUYERS buyers, CONCURRENCY at a time, each from
 * its own IP (X-Forwarded-For with TRUST_PROXY=1), go through the whole storefront flow: create a
 * cart, open the live link, add one shirt, choose delivery, quote, place the order (pay online).
 * The session sells LIMIT shirts at the live price. Checks that exactly LIMIT orders succeed and the
 * stock and live counts agree, and prints the latency of every step.
 *
 * Every live checkout writes the session document and the live product document, so this is the
 * hottest write path in the shop.
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/http/app.js';
import { MockPaymentProvider } from '../../src/providers/payment/mock.js';
import { setPayments } from '../../src/providers/payment/index.js';
import { ConsoleSms, setSms } from '../../src/providers/sms/index.js';
import { VariantModel, type VariantRecord } from '../../src/modules/catalogue/model.js';
import * as delivery from '../../src/modules/delivery/service.js';
import { LiveProductModel } from '../../src/modules/live/model.js';
import * as live from '../../src/modules/live/service.js';
import { OrderModel } from '../../src/modules/orders/model.js';
import { actorOf, insertStaff } from '../helpers/auth.js';
import { stockedProduct } from '../helpers/catalogue.js';
import { connectTestDb, disconnectTestDb } from '../helpers/db.js';
import { removeTempStorage, useTempStorage } from '../helpers/storage.js';
import type { LocalStorage } from '../../src/providers/storage/local.js';

const BUYERS = Number(process.env.LOAD_BUYERS ?? 400);
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const LIMIT = Number(process.env.LOAD_LIMIT ?? 120);

let storage: LocalStorage;
let server: ReturnType<ReturnType<typeof createApp>['listen']>;
let url: string;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
  setSms(new ConsoleSms(false));
  setPayments(new MockPaymentProvider('test-only-mock-payment-secret-0123456789'));
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  setSms(undefined);
  setPayments(undefined);
  await removeTempStorage(storage);
  await disconnectTestDb();
});

interface Answer {
  data?: Record<string, Record<string, unknown>> | null;
  errors?: { extensions?: { code?: string } }[];
}

const timings = new Map<string, number[]>();
function timed(step: string, ms: number) {
  const list = timings.get(step) ?? [];
  list.push(ms);
  timings.set(step, list);
}

async function call(ip: string, step: string, query: string, variables: object): Promise<Answer> {
  const started = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as Answer;
  timed(step, performance.now() - started);
  return body;
}

const codeOf = (a: Answer) => a.errors?.[0]?.extensions?.code ?? null;

async function buyer(i: number, liveCode: string, variantId: string, zoneId: string) {
  const ip = `10.${(i >> 8) & 255}.${i & 255}.7`;
  const started = performance.now();
  const created = await call(ip, 'createCart', 'mutation { createCart { token } }', {});
  if (codeOf(created)) return codeOf(created);
  const token = created.data!.createCart!.token as string;
  for (const [step, query, variables] of [
    [
      'openLiveLink',
      'mutation O($c: String!) { openLiveLink(code: $c) { isLive } }',
      { c: liveCode },
    ],
    [
      'setCartLiveSession',
      'mutation L($t: String!, $c: String) { setCartLiveSession(token: $t, code: $c) { total } }',
      { t: token, c: liveCode },
    ],
    [
      'addCartItem',
      'mutation A($t: String!, $i: CartItemInput!) { addCartItem(token: $t, input: $i) { total } }',
      { t: token, i: { variantId, quantity: 1 } },
    ],
    [
      'setCartDelivery',
      'mutation D($t: String!, $i: CartDeliveryInput!) { setCartDelivery(token: $t, input: $i) { total } }',
      { t: token, i: { method: 'DELIVERY', zoneId } },
    ],
  ] as const) {
    const a = await call(ip, step, query, variables);
    if (codeOf(a)) return codeOf(a);
  }
  const quote = await call(
    ip,
    'quoteCart',
    'query Q($t: String!) { quoteCart(token: $t) { total readyForCheckout } }',
    { t: token },
  );
  const q = quote.data!.quoteCart!;
  if (!q.readyForCheckout) return 'NOT_READY_AT_QUOTE';
  const placed = await call(
    ip,
    'placeOrder',
    'mutation P($i: PlaceOrderInput!) { placeOrder(input: $i) { created order { status } } }',
    {
      i: {
        cartToken: token,
        clientRequestId: crypto.randomUUID(),
        paymentMethod: 'ONLINE',
        customer: { name: `Buyer ${i}`, phone: `071${String(1_000_000 + i).slice(-7)}` },
        address: { area: 'Sinza' },
        expectedTotal: q.total,
      },
    },
  );
  timed('whole buyer', performance.now() - started);
  return codeOf(placed) ?? 'PLACED';
}

const pct = (list: number[], p: number) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
};

it(`live checkout: ${BUYERS} buyers, ${CONCURRENCY} at a time, ${LIMIT} at the live price`, async () => {
  const manager = actorOf(await insertStaff('MANAGER'));
  const { product, m } = await stockedProduct(manager, { onHand: BUYERS, price: 25_000 });
  const zone = await delivery.createZone(manager, {
    name: { sw: 'Dar', en: 'Dar' },
    fee: 5_000,
    estimatedDays: { min: 1, max: 2 },
  });
  const session = await live.createLiveSession(manager, {
    title: { sw: 'Live', en: 'Live' },
    products: [
      {
        productId: product._id.toHexString(),
        livePrice: 15_000,
        quantityLimit: LIMIT,
        maxPerBuyer: 1,
      },
    ],
  });
  await live.setLiveSessionStatus(manager, session._id, 'LIVE');

  const outcomes = new Map<string, number>();
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < BUYERS) {
        const i = next++;
        const outcome = await buyer(i, session.code, m._id.toHexString(), zone._id.toHexString());
        outcomes.set(outcome ?? 'UNKNOWN', (outcomes.get(outcome ?? 'UNKNOWN') ?? 0) + 1);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;

  const rows = [...timings].map(([step, list]) => ({
    step,
    calls: list.length,
    p50: Math.round(pct(list, 50)),
    p95: Math.round(pct(list, 95)),
    p99: Math.round(pct(list, 99)),
    max: Math.round(Math.max(...list)),
  }));
  // eslint-disable-next-line no-console -- the load test report
  console.log(
    `\n${BUYERS} buyers in ${seconds.toFixed(1)} s (${(BUYERS / seconds).toFixed(1)} buyers/s); outcomes:`,
    Object.fromEntries(outcomes),
  );
  // eslint-disable-next-line no-console -- the load test report
  console.table(rows);

  // Exactly LIMIT sold at the live price; everyone else was told it sold out; nothing else failed.
  expect(outcomes.get('PLACED')).toBe(LIMIT);
  for (const code of outcomes.keys()) {
    expect(['PLACED', 'LIVE_SOLD_OUT', 'CART_NOT_READY', 'NOT_READY_AT_QUOTE']).toContain(code);
  }
  const sold = (await LiveProductModel.findOne({ sessionId: session._id }).lean())!;
  expect(sold.sold).toBe(LIMIT);
  expect(await OrderModel.countDocuments({ liveSessionId: session._id })).toBe(LIMIT);
  const variant = (await VariantModel.findById(m._id).lean<VariantRecord>())!;
  expect([variant.onHand, variant.reserved]).toEqual([BUYERS, LIMIT]);
}, 600_000);
