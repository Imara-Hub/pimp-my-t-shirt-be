import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resetEnvCache } from '../../src/config/env.js';

/** The key the fake POS accepts (POS_API_KEY in these tests). */
export const FAKE_POS_KEY = 'test-only-fake-pos-key-0123456789abcdef';

export interface FakePosProduct {
  id: string;
  code: string;
  name: string;
  type: string;
  /** One of the fake POS's categories ('cat-plain' unless given). */
  categoryId: string;
  /** As the POS keeps them: picked when the product is made, or added by a delivery (hex null). */
  colours: { name: string; key: string; hex: string | null }[];
  price: number;
  cost: number;
  active: boolean;
  updatedAt: Date;
}

export interface FakePosCategory {
  id: string;
  name: string;
  active: boolean;
}

const PLAIN_CATEGORY: FakePosCategory = { id: 'cat-plain', name: 'Plain', active: true };

export interface FakePosVariant {
  id: string;
  productId: string;
  sku: string;
  colour: string;
  colourKey: string;
  size: string;
  onHand: number;
  reserved: number;
  /** Goes up with every stock change, as in the POS. */
  stockVersion: number;
  updatedAt: Date;
}

export interface FakePosHold {
  requestId: string;
  reference: string;
  status: 'HELD' | 'CONFIRMED' | 'SOLD' | 'RELEASED';
  lines: { sku: string; quantity: number; returned: number }[];
  returnIds: string[];
  holdMinutes: number;
}

interface GqlBody {
  query?: string;
  variables?: Record<string, unknown> & { since?: string | null };
}

const refusal = (code: string, message: string, extensions: Record<string, unknown> = {}) => ({
  data: null,
  errors: [{ message, extensions: { code, ...extensions } }],
});

/**
 * A stand-in for the POS's online link over real HTTP: it checks the online shop's key, answers
 * onlineCatalogue with what changed since `since` (by updatedAt), and keeps holds for online orders
 * (onlineHold / Confirm / Sell / Release / Return) with the POS's rules: all lines or none, repeats
 * return the first answer, every stock change raises the variant's stockVersion. Each request is
 * handled whole before the next (one Node thread), so holds are atomic like the POS's transactions.
 * It can be switched off or made to answer badly.
 */
export class FakePos {
  /** Sent in full on every read, as the POS does. Starts with Plain (every product's unless given). */
  categories: FakePosCategory[] = [PLAIN_CATEGORY];
  products: FakePosProduct[] = [];
  variants: FakePosVariant[] = [];
  /** 'up' answers; 'down' closes the connection; 'bad' answers with the wrong shape. */
  mode: 'up' | 'down' | 'bad' = 'up';
  /** The next onlineHold is taken, then its answer is lost (the connection drops), like a timeout. */
  loseNextHoldAnswer = false;
  /** The `since` of each request, and its key header. */
  requests: { since: string | null; key: string | undefined; op: string }[] = [];
  holds = new Map<string, FakePosHold>();
  private server: Server | null = null;
  private clock = Date.now() - 60 * 60_000;
  url = '';

  /** A time later than any before it, so each change is newer than the last read. */
  tick(): Date {
    this.clock += 1000;
    return new Date(this.clock);
  }

  product(
    p: Partial<FakePosProduct> & Pick<FakePosProduct, 'id' | 'code' | 'name'>,
  ): FakePosProduct {
    const product = {
      type: 'ROUND_NECK',
      categoryId: 'cat-plain',
      colours: [],
      price: 15_000,
      cost: 8_000,
      active: true,
      ...p,
      updatedAt: this.tick(),
    };
    this.products = [...this.products.filter((x) => x.id !== p.id), product];
    return product;
  }

  variant(
    v: Partial<FakePosVariant> & Pick<FakePosVariant, 'id' | 'productId' | 'sku'>,
  ): FakePosVariant {
    const variant = {
      colour: 'Black',
      colourKey: 'BLACK',
      size: 'M',
      onHand: 10,
      reserved: 0,
      stockVersion: 1,
      ...v,
      updatedAt: this.tick(),
    };
    this.variants = [...this.variants.filter((x) => x.id !== v.id), variant];
    // As the POS: a delivery of a colour the product does not have adds it to the product.
    const product = this.products.find((x) => x.id === variant.productId);
    if (product && !product.colours.some((c) => c.key === variant.colourKey)) {
      product.colours = [
        ...product.colours,
        { name: variant.colour, key: variant.colourKey, hex: null },
      ];
      product.updatedAt = this.tick();
    }
    return variant;
  }

  /**
   * A POS product with a variant for every colour and size (SKU CODE-COLOURKEY-SIZE), each with
   * `onHand` (and `reserved`, if given, from a function of the variant's number).
   */
  shirt(
    p: Partial<FakePosProduct> & Pick<FakePosProduct, 'id' | 'code' | 'name'>,
    grid: {
      colours: readonly (readonly [colour: string, colourKey: string])[];
      sizes: readonly string[];
      onHand: number;
      reserved?: (n: number) => number;
    },
  ): void {
    this.product(p);
    for (const [colour, colourKey] of grid.colours) {
      for (const size of grid.sizes) {
        const n = this.variants.length + 1;
        this.variant({
          id: `${p.id}-v${n}`,
          productId: p.id,
          sku: `${p.code}-${colourKey}-${size}`,
          colour,
          colourKey,
          size,
          onHand: grid.onHand,
          reserved: grid.reserved?.(n) ?? 0,
        });
      }
    }
  }

  /** Changes a product or variant as the POS would (its updatedAt, and a variant's stockVersion, move on). */
  /** Adds or changes a category. As in the POS, its products are sent again on the next read. */
  category(c: FakePosCategory): FakePosCategory {
    this.categories = [...this.categories.filter((x) => x.id !== c.id), c];
    for (const p of this.products) if (p.categoryId === c.id) p.updatedAt = this.tick();
    return c;
  }

  change(id: string, fields: Record<string, unknown>): void {
    const product = this.products.find((x) => x.id === id);
    if (product) Object.assign(product, fields, { updatedAt: this.tick() });
    const variant = this.variants.find((x) => x.id === id);
    if (variant) {
      Object.assign(variant, fields, { updatedAt: this.tick() });
      if ('onHand' in fields || 'reserved' in fields) variant.stockVersion++;
    }
  }

  /** The till sells `quantity` of `sku` if that many are free (true), as the POS's own sale would. */
  tillSale(sku: string, quantity: number): boolean {
    const v = this.bySku(sku);
    if (!v || v.onHand - v.reserved < quantity) return false;
    this.move(v, -quantity, 0);
    return true;
  }

  bySku(sku: string): FakePosVariant | undefined {
    return this.variants.find((v) => v.sku === sku);
  }

  private move(v: FakePosVariant, onHand: number, reserved: number): void {
    v.onHand += onHand;
    v.reserved += reserved;
    v.stockVersion++;
    v.updatedAt = this.tick();
  }

  private holdAnswer(hold: FakePosHold) {
    return {
      requestId: hold.requestId,
      status: hold.status,
      lines: hold.lines.map(({ sku, quantity }) => ({ sku, quantity })),
      variants: hold.lines
        .map((l) => this.bySku(l.sku)!)
        .map(({ id, sku, onHand, reserved, stockVersion }) => ({
          id,
          sku,
          onHand,
          reserved,
          stockVersion,
        })),
    };
  }

  /** Takes the lines (all or none); null when one is short (with the refusal). */
  private take(lines: { sku: string; quantity: number }[]): ReturnType<typeof refusal> | null {
    for (const l of lines) {
      const v = this.bySku(l.sku);
      if (!v) return refusal('NOT_FOUND', `Stock item ${l.sku} not found`);
      const product = this.products.find((p) => p.id === v.productId);
      if (!product?.active || v.onHand - v.reserved < l.quantity) {
        return refusal(
          'INSUFFICIENT_STOCK',
          `Only ${v.onHand - v.reserved} of ${l.sku} available`,
          {
            sku: l.sku,
            available: v.onHand - v.reserved,
          },
        );
      }
    }
    for (const l of lines) this.move(this.bySku(l.sku)!, 0, l.quantity);
    return null;
  }

  private holdOp(body: GqlBody): unknown {
    const q = body.query ?? '';
    const vars = body.variables ?? {};
    const op = /online(Hold|Confirm|Sell|Release|Return)\b/.exec(q)?.[0] ?? '';
    const answer = (field: string, hold: FakePosHold | null) => ({
      data: { [field]: hold ? this.holdAnswer(hold) : null },
    });
    if (op === 'onlineHold') {
      const input = vars.input as {
        requestId: string;
        reference: string;
        lines: { sku: string; quantity: number }[];
        holdMinutes: number;
      };
      const merged = new Map<string, number>();
      for (const l of input.lines) merged.set(l.sku, (merged.get(l.sku) ?? 0) + l.quantity);
      const lines = [...merged].map(([sku, quantity]) => ({ sku, quantity }));
      const earlier = this.holds.get(input.requestId);
      if (earlier) return answer(op, earlier);
      const refused = this.take(lines);
      if (refused) return refused;
      const hold: FakePosHold = {
        requestId: input.requestId,
        reference: input.reference,
        status: 'HELD',
        lines: lines.map((l) => ({ ...l, returned: 0 })),
        returnIds: [],
        holdMinutes: input.holdMinutes,
      };
      this.holds.set(hold.requestId, hold);
      return answer(op, hold);
    }
    const requestId = (
      op === 'onlineReturn' ? (vars.input as { requestId: string }).requestId : vars.id
    ) as string;
    const hold = this.holds.get(requestId) ?? null;
    if (op === 'onlineRelease') {
      if (hold && (hold.status === 'HELD' || hold.status === 'CONFIRMED')) {
        for (const l of hold.lines) this.move(this.bySku(l.sku)!, 0, -l.quantity);
        hold.status = 'RELEASED';
      } else if (hold?.status === 'SOLD') {
        return refusal('BAD_USER_INPUT', `${hold.reference} was already sold`);
      }
      return answer(op, hold);
    }
    if (!hold) return refusal('NOT_FOUND', 'Online hold not found');
    if (op === 'onlineConfirm') {
      if (hold.status === 'RELEASED') {
        const refused = this.take(hold.lines);
        if (refused) return refused;
      }
      if (hold.status !== 'SOLD') hold.status = 'CONFIRMED';
      return answer(op, hold);
    }
    if (op === 'onlineSell') {
      if (hold.status === 'RELEASED') return refusal('BAD_USER_INPUT', 'released');
      if (hold.status !== 'SOLD') {
        for (const l of hold.lines) this.move(this.bySku(l.sku)!, -l.quantity, -l.quantity);
        hold.status = 'SOLD';
      }
      return answer(op, hold);
    }
    if (op === 'onlineReturn') {
      const input = vars.input as { returnId: string; lines: { sku: string; quantity: number }[] };
      if (hold.returnIds.includes(input.returnId)) return answer(op, hold);
      if (hold.status !== 'SOLD') return refusal('BAD_USER_INPUT', 'not sold');
      for (const r of input.lines) {
        const line = hold.lines.find((l) => l.sku === r.sku);
        if (!line || line.returned + r.quantity > line.quantity)
          return refusal('BAD_USER_INPUT', 'too many');
      }
      for (const r of input.lines) {
        hold.lines.find((l) => l.sku === r.sku)!.returned += r.quantity;
        this.move(this.bySku(r.sku)!, r.quantity, 0);
      }
      hold.returnIds.push(input.returnId);
      return answer(op, hold);
    }
    return refusal('BAD_USER_INPUT', 'unknown operation');
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        if (this.mode === 'down') {
          req.socket.destroy();
          return;
        }
        const key = req.headers['x-online-shop-key'] as string | undefined;
        const body = JSON.parse(raw || '{}') as GqlBody;
        const since = body.variables?.since ?? null;
        const op = /online\w+/.exec(body.query ?? '')?.[0] ?? '';
        this.requests.push({ since, key, op });
        res.setHeader('content-type', 'application/json');
        if (key !== FAKE_POS_KEY) {
          res.end(
            JSON.stringify({
              data: null,
              errors: [
                {
                  message: 'Only the online shop can do this.',
                  extensions: { code: 'UNAUTHENTICATED' },
                },
              ],
            }),
          );
          return;
        }
        if (this.mode === 'bad') {
          res.end(JSON.stringify({ data: { onlineCatalogue: { products: 'nope' } } }));
          return;
        }
        if (op === 'onlineHold' && this.loseNextHoldAnswer) {
          this.loseNextHoldAnswer = false;
          this.holdOp(body);
          req.socket.destroy();
          return;
        }
        if (op !== 'onlineCatalogue') {
          res.end(JSON.stringify(this.holdOp(body)));
          return;
        }
        const until = new Date(this.clock + 500);
        const after = (x: { updatedAt: Date }) => !since || x.updatedAt >= new Date(since);
        const strip = <T extends { updatedAt: Date }>({ updatedAt: _u, ...rest }: T) => rest;
        res.end(
          JSON.stringify({
            data: {
              onlineCatalogue: {
                categories: this.categories,
                products: this.products.filter(after).map(strip),
                variants: this.variants.filter(after).map(strip),
                until: until.toISOString(),
              },
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  reset(): void {
    this.categories = [PLAIN_CATEGORY];
    this.products = [];
    this.variants = [];
    this.requests = [];
    this.holds.clear();
    this.mode = 'up';
    this.loseNextHoldAnswer = false;
  }
}

/** Points the online shop at the fake POS (or disconnects it with `null`). */
export function connectPos(url: string | null, key = FAKE_POS_KEY): void {
  if (url) {
    process.env.POS_API_URL = url;
    process.env.POS_API_KEY = key;
  } else {
    delete process.env.POS_API_URL;
    delete process.env.POS_API_KEY;
  }
  resetEnvCache();
}
