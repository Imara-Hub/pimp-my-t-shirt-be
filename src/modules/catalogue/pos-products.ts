import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { slugify } from '../../lib/slug.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput } from '../../lib/validate.js';
import { ProductStatus, type Size } from '../../shared/catalogue.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { posColourLook, posColourName } from '../../shared/pos-colours.js';
import { posLinkedCategory } from './pos-category.js';
import { zLocalizedText, zMoneyTzs, zObjectId } from '../../shared/schemas.js';
import {
  auditSnapshot,
  recordAudit,
  recordChange,
  SYSTEM_ACTOR,
  type Actor,
} from '../audit/service.js';
import { detachUpload } from '../uploads/service.js';
import { applyPosNumbers } from '../stock/service.js';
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
import { lowerNames, posOnSale, refreshSummary, takeProductSlug } from './service.js';

/** A POS product as the POS's onlineCatalogue gives it. */
export interface PosProductData {
  id: string;
  code: string;
  name: string;
  type: string;
  /** The POS category: the product goes in the online category linked to it. Null when not known. */
  categoryId: string | null;
  /**
   * Every colour of the product, also those with no stock yet; hex is null for one never picked. Null when
   * only the product's variants were read (its colours are then left as they are).
   */
  colours: PosColourData[] | null;
  price: number;
  cost: number;
  active: boolean;
}

/** One colour of a POS product. `key` is the colour part of its SKUs (posColourKey here). */
export interface PosColourData {
  name: string;
  key: string;
  hex: string | null;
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
  stockVersion: number;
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

  product = await syncPosColours(product, pos.colours, variants, session);
  const own = await VariantModel.find(
    { productId: product._id, posVariantId: { $ne: null } },
    { posVariantId: 1 },
    { session },
  ).lean<Pick<VariantRecord, 'posVariantId'>[]>();
  const known = new Set(own.map((v) => v.posVariantId));
  for (const v of variants) {
    if (known.has(v.id)) continue;
    await addVariant(product, colourOf(product, v.colourKey), v.size, v.sku, v, session);
  }
  // The new numbers, on the plain shirt and every design printed on it (newer versions only).
  for (const v of variants) await applyPosNumbers(v, session);
  product = await refreshSummary(product._id, session);
  await followPosVisibility(product, session);

  const designs = await ProductModel.find({ printBaseProductId: product._id }, null, {
    session,
  }).lean<ProductRecord[]>();
  for (const design of designs) {
    await mirrorBase(design, product, session);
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
        categoryId: await posLinkedCategory(pos.categoryId, session),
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
  categoryId: pos.categoryId,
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
  dropStaleCompareAt(before, set);
  if (pos.cost !== before.cost) set.cost = pos.cost;
  // The category follows the POS's (read with the product; kept when only variants were read).
  const categoryId = await posLinkedCategory(pos.categoryId, session);
  if (categoryId && !categoryId.equals(before.categoryId ?? undefined)) set.categoryId = categoryId;
  const after = (await ProductModel.findOneAndUpdate(
    { _id: before._id },
    { $set: set },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
  await auditPosChange('product.pos_sync', before, after, session);
  return after;
}

/**
 * A "was" price is only shown above the price. When the POS raises the price to it or past it, the "was"
 * price is cleared (audited with the change) instead of staying stored and blocking later saves.
 */
function dropStaleCompareAt(before: ProductRecord, set: Record<string, unknown>): void {
  const price = set.price as number | undefined;
  if (price !== undefined && before.compareAtPrice !== null && before.compareAtPrice <= price) {
    set.compareAtPrice = null;
  }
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

/**
 * Makes the product's colours the POS's: name, swatch and colour group of each, new ones added. A colour
 * the POS no longer has is removed when nothing is on sale in it (its photos are freed); colours met only
 * on `variants` (older POS products) are added too, with a guessed look. Audited with the product.
 */
async function syncPosColours(
  before: ProductRecord,
  posColours: readonly PosColourData[] | null,
  variants: readonly Pick<PosVariantData, 'colour' | 'colourKey'>[],
  session: ClientSession,
): Promise<ProductRecord> {
  const wanted = new Map<string, PosColourData>();
  for (const c of posColours ?? []) wanted.set(c.key, c);
  for (const v of variants) {
    if (!wanted.has(v.colourKey) && !before.colours.some((c) => c.posColourKey === v.colourKey)) {
      wanted.set(v.colourKey, { name: v.colour, key: v.colourKey, hex: null });
    }
  }
  const colours = await nextColours(
    before,
    [...wanted.values()].map((c) => {
      const name = posColourName(c.name, c.key);
      const look = posColourLook(c.key, c.hex);
      // A colour never picked in the POS keeps the swatch it has here.
      const known = before.colours.find((k) => k.posColourKey === c.key);
      return {
        key: c.key,
        name,
        ...(c.hex || !known ? look : { family: known.family, hex: known.hex }),
      };
    }),
    posColours !== null,
    session,
  );
  return saveColours(before, colours, session);
}

/** A colour as the POS (or a design's plain shirt) has it: its key, name and look. */
interface WantedColour {
  key: string;
  name: ProductColourRecord['name'];
  family: ProductColourRecord['family'];
  hex: string;
}

/**
 * The product's colour list after `wanted`: known colours (by POS key) take its name and look and keep
 * their id and photos, new ones are added. With `removeOthers`, a colour not wanted and with no variant
 * goes (its photos are freed); others always stay.
 */
async function nextColours(
  product: ProductRecord,
  wanted: readonly WantedColour[],
  removeOthers: boolean,
  session: ClientSession,
): Promise<ProductColourRecord[]> {
  const byKey = new Map(wanted.map((w) => [w.key, w]));
  const used = new Set(
    (
      await VariantModel.find({ productId: product._id }, { colourId: 1 }, { session }).lean<
        Pick<VariantRecord, 'colourId'>[]
      >()
    ).map((v) => v.colourId.toHexString()),
  );
  const next: ProductColourRecord[] = [];
  for (const colour of product.colours) {
    const want = colour.posColourKey ? byKey.get(colour.posColourKey) : undefined;
    if (want) {
      next.push({ ...colour, name: want.name, family: want.family, hex: want.hex });
      byKey.delete(want.key);
    } else if (!removeOthers || used.has(colour._id.toHexString())) {
      next.push(colour);
    } else {
      for (const photo of colour.photos) await detachUpload(photo.uploadId, session);
    }
  }
  for (const want of byKey.values()) {
    next.push({
      _id: new Types.ObjectId(),
      name: want.name,
      family: want.family,
      hex: want.hex,
      photos: [],
      posColourKey: want.key,
    });
  }
  return next;
}

/** Saves `colours` when they differ, then refreshes the summary (colour groups) and audits it. */
async function saveColours(
  before: ProductRecord,
  colours: ProductColourRecord[],
  session: ClientSession,
): Promise<ProductRecord> {
  const same = (a: ProductColourRecord, b: ProductColourRecord) =>
    a._id.equals(b._id) &&
    a.name.sw === b.name.sw &&
    a.name.en === b.name.en &&
    a.family === b.family &&
    a.hex === b.hex;
  if (
    colours.length === before.colours.length &&
    colours.every((c, i) => same(c, before.colours[i]!))
  ) {
    return before;
  }
  await ProductModel.updateOne({ _id: before._id }, { $set: { colours } }, { session });
  const after = await refreshSummary(before._id, session);
  await auditPosChange('product.pos_colours', before, after, session);
  return after;
}

function colourOf(product: ProductRecord, posColourKey: string): ProductColourRecord {
  const colour = product.colours.find((c) => c.posColourKey === posColourKey);
  // syncPosColours / nextColours ran first, so the colour is there.
  if (!colour)
    throw new Error(`Colour ${posColourKey} missing on product ${product._id.toHexString()}`);
  return colour;
}

/**
 * A new size and colour selling a POS variant, with no stock until the POS's numbers are copied onto
 * it (applyPosNumbers, a POS_SYNC movement).
 */
async function addVariant(
  product: ProductRecord,
  colour: ProductColourRecord,
  size: Size,
  sku: string,
  link: { id: string; sku: string },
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
}

/**
 * Marks a product not available while the POS does not have it on sale (posOffSale): the storefront
 * still shows it but it cannot be bought. Its status is left alone.
 */
async function followPosVisibility(product: ProductRecord, session: ClientSession): Promise<void> {
  const offSale = !(await posOnSale(product, session));
  if ((product.posOffSale ?? false) === offSale) return;
  const after = (await ProductModel.findOneAndUpdate(
    { _id: product._id },
    { $set: { posOffSale: offSale } },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
  await auditPosChange(
    offSale ? 'product.pos_off_sale' : 'product.pos_on_sale',
    product,
    after,
    session,
  );
}

/**
 * Products an earlier sync moved back to DRAFT because the POS had them off sale (hiddenByPos) go back on
 * the storefront, marked not available if the POS still has them off sale. Each is checked against its POS
 * link here: the sync only looks again at products the POS changes. Safe to run any number of times.
 * Returns how many were put back.
 */
export async function retireHiddenByPos(): Promise<number> {
  const hidden = await ProductModel.find({ hiddenByPos: true }).lean<ProductRecord[]>();
  let restored = 0;
  for (const product of hidden) {
    const set: Record<string, unknown> = {
      hiddenByPos: false,
      posOffSale: !(await posOnSale(product)),
    };
    const back = product.status === ProductStatus.DRAFT;
    if (back) set.status = ProductStatus.PUBLISHED;
    const result = await ProductModel.updateOne(
      { _id: product._id, hiddenByPos: true, status: product.status },
      { $set: set },
    );
    if (back && result.modifiedCount === 1) restored += 1;
  }
  return restored;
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
  session: ClientSession,
): Promise<ProductRecord> {
  const set: Record<string, unknown> = {};
  const price = base.price + (before.printFee ?? 0);
  if (price !== before.price) set.price = price;
  dropStaleCompareAt(before, set);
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

  // The plain shirt's colours, with its names and look; the design keeps its own photos.
  design = await saveColours(
    design,
    await nextColours(
      design,
      base.colours.flatMap((c) =>
        c.posColourKey ? [{ key: c.posColourKey, name: c.name, family: c.family, hex: c.hex }] : [],
      ),
      true,
      session,
    ),
    session,
  );

  const own = await VariantModel.find(
    { productId: design._id },
    { posVariantId: 1 },
    { session },
  ).lean<Pick<VariantRecord, 'posVariantId'>[]>();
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
      session,
    );
    // The same POS stock as the plain shirt: its numbers, as last copied.
    await applyPosNumbers(
      {
        id: plain.posVariantId!,
        onHand: plain.onHand,
        reserved: plain.reserved,
        stockVersion: plain.posStockVersion ?? 0,
      },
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
    // Staff pick the design's category (one of the POS's when it is connected), now or later.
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
    return mirrorBase(created, base, session);
  });
}
