import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { SIZES } from '../../shared/catalogue.js';
import type { PosCategoryData } from '../catalogue/pos-category.js';
import type { PosProductData, PosVariantData } from '../catalogue/pos-products.js';

/** The POS's answer to onlineCatalogue: every category, changed products and variants, and when the read started. */
export interface PosCatalogue {
  categories: PosCategoryData[];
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

/**
 * The POS answered, but said no: not enough stock (INSUFFICIENT_STOCK, with the SKU and how many are
 * left), an unknown SKU or hold (NOT_FOUND), or a call that does not fit the hold (BAD_USER_INPUT).
 * Repeating the call gives the same answer.
 */
export class PosRefusedError extends Error {
  override name = 'PosRefusedError';
  constructor(
    readonly code: string,
    message: string,
    readonly sku: string | null = null,
    readonly available: number | null = null,
  ) {
    super(`POS refused (${code}): ${message}`);
  }
}

const POS_TIMEOUT_MS = 15_000;
/** Codes the POS uses for "no" (the call reached it and was understood). */
const REFUSALS = new Set(['INSUFFICIENT_STOCK', 'NOT_FOUND', 'BAD_USER_INPUT']);

const CATALOGUE_QUERY = /* GraphQL */ `
  query OnlineCatalogue($since: DateTime) {
    onlineCatalogue(since: $since) {
      categories {
        id
        name
        active
      }
      products {
        id
        code
        name
        type
        categoryId
        colours {
          name
          key
          hex
        }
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
        stockVersion
      }
      until
    }
  }
`;

const zCount = z.number().int().min(0);
const CatalogueAnswer = z.object({
  data: z.object({
    onlineCatalogue: z.object({
      categories: z.array(
        z.object({ id: z.string().min(1), name: z.string(), active: z.boolean() }),
      ),
      products: z.array(
        z.object({
          id: z.string().min(1),
          code: z.string().min(1),
          name: z.string(),
          type: z.string().min(1),
          categoryId: z.string().min(1),
          colours: z.array(
            z.object({
              name: z.string(),
              key: z.string().min(1),
              hex: z
                .string()
                .regex(/^#[0-9A-Fa-f]{6}$/)
                .nullable(),
            }),
          ),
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
          stockVersion: zCount,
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
  const errors = (
    body as {
      errors?: {
        message?: string;
        extensions?: { code?: string; sku?: unknown; available?: unknown };
      }[];
    } | null
  )?.errors;
  if (errors?.length) {
    const first = errors[0]!;
    const code = first.extensions?.code ?? 'ERROR';
    if (REFUSALS.has(code)) {
      const { sku, available } = first.extensions ?? {};
      throw new PosRefusedError(
        code,
        (first.message ?? code).slice(0, 200),
        typeof sku === 'string' ? sku : null,
        typeof available === 'number' ? available : null,
      );
    }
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

// --- holds for online orders ------------------------------------------------------------------

/** A POS variant's stock as the POS has it now; `stockVersion` goes up with every change. */
export interface PosStock {
  id: string;
  sku: string;
  onHand: number;
  reserved: number;
  stockVersion: number;
}

/** The POS's answer to a hold call: the hold and the stock of what it holds, after the call. */
export interface PosHoldAnswer {
  requestId: string;
  status: 'HELD' | 'CONFIRMED' | 'SOLD' | 'RELEASED';
  lines: { sku: string; quantity: number }[];
  variants: PosStock[];
}

export interface PosLine {
  sku: string;
  quantity: number;
}

const HOLD_FIELDS =
  'requestId status lines { sku quantity } variants { id sku onHand reserved stockVersion }';

const zStock = z.object({
  id: z.string().min(1),
  sku: z.string().min(1),
  onHand: zCount,
  reserved: zCount,
  stockVersion: zCount,
});
const zHold = z.object({
  requestId: z.string().min(1),
  status: z.enum(['HELD', 'CONFIRMED', 'SOLD', 'RELEASED']),
  lines: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().min(1) })),
  variants: z.array(zStock),
});

async function holdCall(
  field: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<PosHoldAnswer | null> {
  const body = await posRequest(query, variables);
  const parsed = z.object({ data: z.object({ [field]: zHold.nullable() }) }).safeParse(body);
  if (!parsed.success) {
    throw new PosUnavailableError('BAD_ANSWER', parsed.error.issues[0]?.path.join('.') ?? 'shape');
  }
  return parsed.data.data[field] as PosHoldAnswer | null;
}

/**
 * Holds `lines` in the POS for an online order, all or none, for `holdMinutes` (5-120). The same
 * requestId returns the first hold. PosRefusedError INSUFFICIENT_STOCK when the POS is short.
 */
export async function posHold(input: {
  requestId: string;
  reference: string;
  lines: PosLine[];
  holdMinutes: number;
}): Promise<PosHoldAnswer> {
  return (await holdCall(
    'onlineHold',
    `mutation ($input: OnlineHoldInput!) { onlineHold(input: $input) { ${HOLD_FIELDS} } }`,
    { input },
  ))!;
}

export type PosHoldOp = 'CONFIRM' | 'SELL' | 'RELEASE' | 'RETURN';

const OP_FIELD: Record<PosHoldOp, string> = {
  CONFIRM: 'onlineConfirm',
  SELL: 'onlineSell',
  RELEASE: 'onlineRelease',
  RETURN: 'onlineReturn',
};

/**
 * The later steps of a hold, all safe to repeat: CONFIRM (stops the expiry; a released hold is taken
 * again), SELL (left the shelf), RELEASE (given back; null if nothing was held), RETURN (sold shirts
 * back on the shelf, once per returnId).
 */
export async function posHoldStep(
  op: PosHoldOp,
  requestId: string,
  ret?: { returnId: string; lines: PosLine[] },
): Promise<PosHoldAnswer | null> {
  const field = OP_FIELD[op];
  if (op === 'RETURN') {
    return holdCall(
      field,
      `mutation ($input: OnlineReturnInput!) { ${field}(input: $input) { ${HOLD_FIELDS} } }`,
      { input: { requestId, returnId: ret!.returnId, lines: ret!.lines } },
    );
  }
  return holdCall(
    field,
    `mutation ($id: String!) { ${field}(requestId: $id) { ${HOLD_FIELDS} } }`,
    { id: requestId },
  );
}
