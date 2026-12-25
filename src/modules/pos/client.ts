import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { SIZES } from '../../shared/catalogue.js';
import type { PosProductData, PosVariantData } from '../catalogue/pos-products.js';

/** The POS's answer to onlineCatalogue: products, variants and when the read started. */
export interface PosCatalogue {
  products: PosProductData[];
  variants: PosVariantData[];
  until: Date;
}

/** The POS did not answer, refused the key, or sent something unexpected. Never contains the key. */
export class PosUnavailableError extends Error {
  override name = 'PosUnavailableError';
  constructor(
    readonly reason: 'NOT_CONFIGURED' | 'UNREACHABLE' | 'REFUSED' | 'BAD_ANSWER',
    detail: string,
  ) {
    super(`POS ${reason.toLowerCase()}: ${detail}`);
  }
}

const POS_TIMEOUT_MS = 15_000;

const CATALOGUE_QUERY = /* GraphQL */ `
  query OnlineCatalogue($since: DateTime) {
    onlineCatalogue(since: $since) {
      products {
        id
        code
        name
        type
        price
        cost
        active
      }
      variants {
        id
        productId
        sku
        colour
        colourKey
        size
        onHand
        reserved
      }
      until
    }
  }
`;

const zCount = z.number().int().min(0);
const CatalogueAnswer = z.object({
  data: z.object({
    onlineCatalogue: z.object({
      products: z.array(
        z.object({
          id: z.string().min(1),
          code: z.string().min(1),
          name: z.string(),
          type: z.string().min(1),
          price: z.number().int().min(0),
          cost: z.number().int().min(0),
          active: z.boolean(),
        }),
      ),
      variants: z.array(
        z.object({
          id: z.string().min(1),
          productId: z.string().min(1),
          sku: z
            .string()
            .min(2)
            .max(40)
            .regex(/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/),
          colour: z.string(),
          colourKey: z.string().min(1),
          size: z.enum(SIZES),
          onHand: zCount,
          reserved: zCount,
        }),
      ),
      until: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
    }),
  }),
});

/** Sends one GraphQL request to the POS as the online shop (its key in X-Online-Shop-Key). */
async function posRequest(query: string, variables: Record<string, unknown>): Promise<unknown> {
  const env = getEnv();
  if (!env.POS_API_URL || !env.POS_API_KEY) {
    throw new PosUnavailableError('NOT_CONFIGURED', 'POS_API_URL is not set');
  }
  let response: Response;
  try {
    response = await fetch(new URL('/graphql', env.POS_API_URL), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-online-shop-key': env.POS_API_KEY },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(POS_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PosUnavailableError('UNREACHABLE', err instanceof Error ? err.message : 'no answer');
  }
  const body: unknown = await response.json().catch(() => null);
  const errors = (body as { errors?: { extensions?: { code?: string } }[] } | null)?.errors;
  if (errors?.length) {
    const code = errors[0]?.extensions?.code ?? 'ERROR';
    throw new PosUnavailableError(code === 'UNAUTHENTICATED' ? 'REFUSED' : 'BAD_ANSWER', code);
  }
  if (!response.ok) throw new PosUnavailableError('BAD_ANSWER', `HTTP ${response.status}`);
  return body;
}

/** What changed in the POS since `since` (everything when null), checked against the expected shape. */
export async function fetchPosCatalogue(since: Date | null): Promise<PosCatalogue> {
  const body = await posRequest(CATALOGUE_QUERY, { since: since?.toISOString() ?? null });
  const parsed = CatalogueAnswer.safeParse(body);
  if (!parsed.success) {
    throw new PosUnavailableError('BAD_ANSWER', parsed.error.issues[0]?.path.join('.') ?? 'shape');
  }
  return parsed.data.data.onlineCatalogue;
}
