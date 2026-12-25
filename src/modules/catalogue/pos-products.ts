import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { slugify } from '../../lib/slug.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput } from '../../lib/validate.js';
import { ProductStatus, type Size } from '../../shared/catalogue.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { guessColour } from '../../shared/pos-colours.js';
import { zLocalizedText, zMoneyTzs, zObjectId } from '../../shared/schemas.js';
import {
  auditSnapshot,
  recordAudit,
  recordChange,
  SYSTEM_ACTOR,
  type Actor,
} from '../audit/service.js';
import { applyPosStock } from '../stock/service.js';
import {
  CategoryModel,
  PRODUCT_ENTITY,
  ProductModel,
  VARIANT_ENTITY,
  VariantModel,
  type ProductColourRecord,
  type ProductRecord,
  type VariantRecord,
} from './model.js';
import {
  lowerNames,
  posOnSale,
  publishMissing,
  refreshSummary,
  takeProductSlug,
} from './service.js';

/** A POS product as the POS's onlineCatalogue gives it. */
export interface PosProductData {
  id: string;
  code: string;
  name: string;
  type: string;
  price: number;
  cost: number;
  active: boolean;
}

/** A POS size and colour with its stock. */
export interface PosVariantData {
  id: string;
  productId: string;
  sku: string;
  colour: string;
  colourKey: string;
  size: Size;
  onHand: number;
  reserved: number;
}

/** What one product's sync did, for the sync's summary. */
export interface PosProductResult {
  created: boolean;
  /** Not made online: the POS has no price for it yet. */
  skipped: boolean;
}

const POS_NAME_MAX = 120;
const posName = (name: string) => name.trim().slice(0, POS_NAME_MAX) || 'T-shirt';

/** The online code a printed design adds to its plain shirt's SKUs, e.g. RN1-BLACK-M-P3F9A2C. */
const designCode = (designId: Types.ObjectId) =>
  `P${designId.toHexString().slice(-6).toUpperCase()}`;

/**
 * Makes or updates the online product of a POS product, inside the sync's transaction: name, price,
 * cost and on-sale flag from the POS (audited), new colours and sizes added, stock moved by what
 * changed in the POS, and the same for every design printed on it. `variants` are the POS variants
 * that changed (all of them on a full sync). A product the POS switches off (or leaves unpriced) is
 * taken off the storefront and comes back by itself when the POS puts it on sale again.
 */
export async function applyPosProduct(
  pos: PosProductData,
  variants: readonly PosVariantData[],
  session: ClientSession,
  now = new Date(),
): Promise<PosProductResult> {
  let product = await ProductModel.findOne({ 'pos.productId': pos.id }, null, {
    session,
  }).lean<ProductRecord>();
  const created = !product;
  if (!product) {
    // The online price must be at least 1 TZS: an unpriced POS product waits until it has a price.
    if (pos.price < 1) return { created: false, skipped: true };
    product = await createFromPos(pos, session, now);
  } else {
    product = await updateFromPos(product, pos, session, now);
  }

  product = await addPosColours(product, variants, session);
  const byPosId = new Map(variants.map((v) => [v.id, v]));
  const own = await VariantModel.find(
    { productId: product._id, posVariantId: { $ne: null } },
    null,
    {
      session,
    },
  ).lean<VariantRecord[]>();
  const known = new Set(own.map((v) => v.posVariantId));
  for (const variant of own) {
    const change = byPosId.get(variant.posVariantId!);
    if (change) await applyPosStock(variant, change, session);
  }
  for (const v of variants) {
    if (known.has(v.id)) continue;
    await addVariant(product, colourOf(product, v.colourKey), v.size, v.sku, v, v, session);
  }
  product = await refreshSummary(product._id, session);
  await followPosVisibility(product, session);

  const designs = await ProductModel.find({ printBaseProductId: product._id }, null, {
    session,
  }).lean<ProductRecord[]>();
  for (const design of designs) {
    await mirrorBase(design, product, byPosId, session);
  }
  return { created, skipped: false };
}

async function createFromPos(
  pos: PosProductData,
  session: ClientSession,
  now: Date,
): Promise<ProductRecord> {
  const _id = new Types.ObjectId();
  const name = posName(pos.name);
  const slug = await takeProductSlug(_id, null, slugify(name, 'product'), session);
  const [doc] = await ProductModel.create(
    [
      {
        _id,
        name: { sw: name, en: name },
        description: null,
        slug,
        categoryId: null,
        status: ProductStatus.DRAFT,
        price: pos.price,
        compareAtPrice: null,
        cost: pos.cost,
        colours: [],
        pos: posLink(pos, now),
        sortName: lowerNames({ sw: name, en: name }),
      },
    ],
    { session },
  );
  const product = doc!.toObject<ProductRecord>();
  await recordAudit(
    {
      actor: SYSTEM_ACTOR,
      action: 'product.pos_create',
      entityType: PRODUCT_ENTITY,
      entityId: _id,
      after: auditSnapshot(product),
    },
    session,
  );
  return product;
}

const posLink = (pos: PosProductData, now: Date) => ({
  productId: pos.id,
  code: pos.code,
  type: pos.type,
  name: pos.name,
  price: pos.price,
  active: pos.active,
  syncedAt: now,
});

/** Name, price and cost from the POS; audited when they change (rule 13). */
async function updateFromPos(
  before: ProductRecord,
  pos: PosProductData,
  session: ClientSession,
  now: Date,
): Promise<ProductRecord> {
  const name = posName(pos.name);
  const set: Record<string, unknown> = { pos: posLink(pos, now) };
  if (before.name.sw !== name || before.name.en !== name) {
    Object.assign(set, {
      name: { sw: name, en: name },
      sortName: lowerNames({ sw: name, en: name }),
    });
  }
  // An unpriced POS product keeps its last online price; it is off sale until the POS prices it.
  if (pos.price >= 1 && pos.price !== before.price) set.price = pos.price;
  if (pos.cost !== before.cost) set.cost = pos.cost;
  const after = (await ProductModel.findOneAndUpdate(
    { _id: before._id },
    { $set: set },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
  await auditPosChange('product.pos_sync', before, after, session);
  return after;
}

async function auditPosChange(
  action: string,
  before: ProductRecord,
  after: ProductRecord,
  session: ClientSession,
): Promise<void> {
  // The last sync time is not a change worth an audit entry.
  const strip = (p: ProductRecord) => ({ ...p, pos: p.pos ? { ...p.pos, syncedAt: null } : null });
  await recordChange(
    {
      actor: SYSTEM_ACTOR,
      action,
      entityType: PRODUCT_ENTITY,
      entityId: before._id,
      before: strip(before),
      after: strip(after),
    },
    session,
  );
}

/** Adds the colours of `variants` the product does not have yet, with a guessed colour group. */
async function addPosColours(
  product: ProductRecord,
  variants: readonly Pick<PosVariantData, 'colour' | 'colourKey'>[],
  session: ClientSession,
): Promise<ProductRecord> {
  const have = new Set(product.colours.map((c) => c.posColourKey));
  const added: ProductColourRecord[] = [];
  for (const v of variants) {
    if (have.has(v.colourKey)) continue;
    have.add(v.colourKey);
    const name = v.colour.trim().slice(0, 40) || v.colourKey;
    added.push({
      _id: new Types.ObjectId(),
      name: { sw: name, en: name },
      ...guessColour(v.colourKey),
      photos: [],
      posColourKey: v.colourKey,
    });
  }
  return copyColours(product, added, session);
}

async function copyColours(
  product: ProductRecord,
  added: ProductColourRecord[],
  session: ClientSession,
): Promise<ProductRecord> {
  if (added.length === 0) return product;
  return (await ProductModel.findOneAndUpdate(
    { _id: product._id },
    { $push: { colours: { $each: added } } },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
}

function colourOf(product: ProductRecord, posColourKey: string): ProductColourRecord {
  const colour = product.colours.find((c) => c.posColourKey === posColourKey);
  // addPosColours / mirrorColours ran first, so the colour is there.
  if (!colour)
    throw new Error(`Colour ${posColourKey} missing on product ${product._id.toHexString()}`);
  return colour;
}

/** A new size and colour selling a POS variant, its stock taken from the POS (a POS_SYNC movement). */
async function addVariant(
  product: ProductRecord,
  colour: ProductColourRecord,
  size: Size,
  sku: string,
  link: { id: string; sku: string },
  stock: { onHand: number; reserved: number },
  session: ClientSession,
): Promise<void> {
  const [doc] = await VariantModel.create(
    [
      {
        productId: product._id,
        colourId: colour._id,
        size,
        sku,
        price: null,
        compareAtPrice: null,
        cost: null,
        active: true,
        posVariantId: link.id,
        posSku: link.sku,
      },
    ],
    { session },
  );
  const variant = doc!.toObject<VariantRecord>();
  await recordAudit(
    {
      actor: SYSTEM_ACTOR,
      action: 'variant.pos_create',
      entityType: VARIANT_ENTITY,
      entityId: variant._id,
      after: auditSnapshot(variant),
    },
    session,
  );
  await applyPosStock(variant, stock, session);
}

/**
 * Takes a product off the storefront while the POS does not have it on sale (hiddenByPos), and puts
 * it back once the POS does, if it can still be published. A status staff chose is left alone.
 */
async function followPosVisibility(product: ProductRecord, session: ClientSession): Promise<void> {
  const onSale = await posOnSale(product, session);
  let set: Record<string, unknown> | null = null;
  if (!onSale && product.status === ProductStatus.PUBLISHED) {
    set = { status: ProductStatus.DRAFT, hiddenByPos: true };
  } else if (onSale && product.hiddenByPos && product.status === ProductStatus.DRAFT) {
    if ((await publishMissing(product, session, { checkCategory: true })).length === 0) {
      set = {
        status: ProductStatus.PUBLISHED,
        hiddenByPos: false,
        publishedAt: product.publishedAt ?? new Date(),
      };
    }
  }
  if (!set) return;
  const after = (await ProductModel.findOneAndUpdate(
    { _id: product._id, status: product.status },
    { $set: set },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
  await auditPosChange(onSale ? 'product.pos_show' : 'product.pos_hide', product, after, session);
}

// --- printed-on-demand designs ----------------------------------------------------------------

/**
 * Brings a design up to date with the plain POS shirt it is printed on: price (plain price + print
 * fee) and cost, colours and sizes the shirt gained, stock of the POS variants in `changes`, and
 * whether it can be on sale.
 */
async function mirrorBase(
  before: ProductRecord,
  base: ProductRecord,
  changes: ReadonlyMap<string, { onHand: number; reserved: number }>,
  session: ClientSession,
): Promise<ProductRecord> {
  const set: Record<string, unknown> = {};
  const price = base.price + (before.printFee ?? 0);
  if (price !== before.price) set.price = price;
  if (base.cost !== before.cost) set.cost = base.cost;
  let design = before;
  if (Object.keys(set).length) {
    design = (await ProductModel.findOneAndUpdate(
      { _id: before._id },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean<ProductRecord>())!;
    await auditPosChange('product.pos_sync', before, design, session);
  }

  const have = new Set(design.colours.map((c) => c.posColourKey));
  design = await copyColours(
    design,
    base.colours
      .filter((c) => c.posColourKey && !have.has(c.posColourKey))
      .map((c) => ({ ...c, _id: new Types.ObjectId(), photos: [] })),
    session,
  );

  const own = await VariantModel.find({ productId: design._id }, null, { session }).lean<
    VariantRecord[]
  >();
  for (const variant of own) {
    const change = variant.posVariantId ? changes.get(variant.posVariantId) : undefined;
    if (change) await applyPosStock(variant, change, session);
  }
  const known = new Set(own.map((v) => v.posVariantId));
  const baseVariants = await VariantModel.find(
    { productId: base._id, posVariantId: { $ne: null } },
    null,
    { session },
  ).lean<VariantRecord[]>();
  for (const plain of baseVariants) {
    if (known.has(plain.posVariantId)) continue;
    const posColour = base.colours.find((c) => c._id.equals(plain.colourId))?.posColourKey;
    if (!posColour) continue;
    await addVariant(
      design,
      colourOf(design, posColour),
      plain.size,
      `${plain.posSku ?? plain.sku}-${designCode(design._id)}`,
      { id: plain.posVariantId!, sku: plain.posSku ?? plain.sku },
      // The POS numbers last seen for the plain shirt.
      { onHand: plain.posOnHand ?? 0, reserved: plain.posReserved ?? 0 },
      session,
    );
  }
  design = await refreshSummary(design._id, session);
  await followPosVisibility(design, session);
  return design;
}

const CreatePrintedProductInput = z
  .object({
    /** The online id of the plain POS product the design is printed on. */
    baseProductId: zObjectId,
    name: zLocalizedText(120),
    description: zLocalizedText(5000).nullable().optional(),
    categoryId: zObjectId.nullable().optional(),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .min(1)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: 'may only use a-z, 0-9 and single dashes' })
      .optional(),
    /** Added to the plain shirt's POS price. */
    printFee: zMoneyTzs,
    compareAtPrice: zMoneyTzs.nullable().optional(),
  })
  .strict();

/**
 * A printed-on-demand design (a draft): an online product printed on a plain POS shirt. It has the
 * shirt's colours and sizes and sells its stock; its price is the shirt's POS price + printFee, its
 * cost the shirt's. Photos, category and description are added as for any product.
 */
export async function createPrintedProduct(
  actor: Actor,
  rawInput: unknown,
): Promise<ProductRecord> {
  const input = parseInput(CreatePrintedProductInput, rawInput);
  return withTransaction(async (session) => {
    const base = await ProductModel.findById(input.baseProductId, null, {
      session,
    }).lean<ProductRecord>();
    if (!base) throw notFound('Product');
    if (!base.pos) {
      throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', {
        fields: { baseProductId: 'must be a plain shirt from the POS' },
      });
    }
    const price = base.price + input.printFee;
    if (input.compareAtPrice != null && input.compareAtPrice <= price) {
      throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', {
        fields: { compareAtPrice: 'must be more than the price' },
      });
    }
    let categoryId: Types.ObjectId | null = null;
    if (input.categoryId) {
      categoryId = new Types.ObjectId(input.categoryId);
      if (!(await CategoryModel.exists({ _id: categoryId }).session(session))) {
        throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', {
          fields: { categoryId: 'is not a known category' },
        });
      }
    }
    const _id = new Types.ObjectId();
    const slug = await takeProductSlug(
      _id,
      input.slug ?? null,
      slugify(input.name.en, 'product'),
      session,
    );
    const [doc] = await ProductModel.create(
      [
        {
          _id,
          name: input.name,
          description: input.description ?? null,
          slug,
          categoryId,
          status: ProductStatus.DRAFT,
          price,
          compareAtPrice: input.compareAtPrice ?? null,
          cost: base.cost,
          colours: [],
          printBaseProductId: base._id,
          printFee: input.printFee,
          sortName: lowerNames(input.name),
        },
      ],
      { session },
    );
    const created = doc!.toObject<ProductRecord>();
    await recordAudit(
      {
        actor,
        action: 'product.create_printed',
        entityType: PRODUCT_ENTITY,
        entityId: _id,
        after: auditSnapshot(created),
      },
      session,
    );
    return mirrorBase(created, base, new Map(), session);
  });
}
