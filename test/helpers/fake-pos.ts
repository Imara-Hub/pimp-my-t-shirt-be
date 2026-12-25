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
  price: number;
  cost: number;
  active: boolean;
  updatedAt: Date;
}

export interface FakePosVariant {
  id: string;
  productId: string;
  sku: string;
  colour: string;
  colourKey: string;
  size: string;
  onHand: number;
  reserved: number;
  updatedAt: Date;
}

/**
 * A stand-in for the POS's onlineCatalogue over real HTTP: it checks the online shop's key, answers
 * with what changed since `since` (by updatedAt), and can be switched off or made to answer badly.
 */
export class FakePos {
  products: FakePosProduct[] = [];
  variants: FakePosVariant[] = [];
  /** 'up' answers; 'down' closes the connection; 'bad' answers with the wrong shape. */
  mode: 'up' | 'down' | 'bad' = 'up';
  /** The `since` of each request, and its key header. */
  requests: { since: string | null; key: string | undefined }[] = [];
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
      ...v,
      updatedAt: this.tick(),
    };
    this.variants = [...this.variants.filter((x) => x.id !== v.id), variant];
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

  /** Changes a product or variant as the POS would (its updatedAt moves on). */
  change(id: string, fields: Record<string, unknown>): void {
    for (const list of [this.products, this.variants] as { id: string; updatedAt: Date }[][]) {
      const item = list.find((x) => x.id === id);
      if (item) Object.assign(item, fields, { updatedAt: this.tick() });
    }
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
        const body = JSON.parse(raw || '{}') as { variables?: { since?: string | null } };
        const since = body.variables?.since ?? null;
        this.requests.push({ since, key });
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
        const until = new Date(this.clock + 500);
        const after = (x: { updatedAt: Date }) => !since || x.updatedAt >= new Date(since);
        const strip = <T extends { updatedAt: Date }>({ updatedAt: _u, ...rest }: T) => rest;
        res.end(
          JSON.stringify({
            data: {
              onlineCatalogue: {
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
    this.products = [];
    this.variants = [];
    this.requests = [];
    this.mode = 'up';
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
