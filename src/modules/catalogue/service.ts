import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { duplicateKeyOn } from '../../lib/mongo-errors.js';
import {
  keysetAfterFilter,
  keysetSortSpec,
  toKeysetConnection,
  type Connection,
  type KeysetSort,
  type SortValue,
  newestFirst,
} from '../../lib/pagination.js';
import {
  firstFreeSlug,
  foldAccents,
  SLUG_PATTERN,
  slugFamilyRegex,
  slugify,
} from '../../lib/slug.js';
import { assertTransition } from '../../lib/state-machine.js';
import { withTransaction } from '../../lib/transactions.js';
import { posConnected } from '../../lib/pos-link.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import {
  COLOUR_FAMILIES,
  MAX_COLOURS_PER_PRODUCT,
  MAX_PHOTOS_PER_COLOUR,
  MAX_VARIANTS_PER_CALL,
  PRODUCT_TRANSITIONS,
  ProductSort,
  ProductStatus,
  SIZES,
  type Size,
} from '../../shared/catalogue.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { languageOf, type LocalizedText } from '../../shared/localized.js';
import { zLocalizedText, zMoneyTzs, zObjectId, zPageArgs } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit, recordChange, type Actor } from '../audit/service.js';
import { inStockProductIds } from '../stock/service.js';
import { categoryFromPos } from './pos-category.js';
import { UploadPurpose } from '../uploads/rules.js';
import {
  attachUpload,
  detachUpload,
  imageColumns,
  replaceImage,
  variantKey,
} from '../uploads/service.js';
import {
  CATEGORY_ENTITY,
  CategoryModel,
  PRODUCT_ENTITY,
  ProductModel,
  ProductSlugModel,
  VARIANT_ENTITY,
  VariantModel,
  type CategoryRecord,
  type ProductColourRecord,
  type ProductPhotoRecord,
  type ProductRecord,
  type VariantRecord,
  type VariantView,
} from './model.js';

// --- input schemas ----------------------------------------------------------------------------

const zSlug = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(80)
  .regex(SLUG_PATTERN, { message: 'may only use a-z, 0-9 and single dashes' });
/** A selling price: whole TZS, at least 1. */
const zPrice = zMoneyTzs.pipe(z.number().min(1, { message: 'must be at least 1' }));
const zSku = z
  .string()
  .trim()
  .toUpperCase()
  .min(2)
  .max(40)
  .regex(/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/, { message: 'may only use A-Z, 0-9 and single dashes' });
const zHex = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^#[0-9a-f]{6}$/, { message: 'must look like #1a2b3c' });
const zSize = z.enum(SIZES);
const zFamily = z.enum(COLOUR_FAMILIES);
const zName = zLocalizedText(120);
const zDescription = zLocalizedText(5000);
const zSearch = z.string().trim().min(1).max(100);

const CreateCategoryInput = z
  .object({
    name: zLocalizedText(60),
    slug: zSlug.optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    description: zLocalizedText(300).nullable().optional(),
    /** A READY CATEGORY_IMAGE upload; null removes the image. */
    imageUploadId: zObjectId.nullable().optional(),
  })
  .strict();
const UpdateCategoryInput = CreateCategoryInput.partial()
  .extend({ active: z.boolean().optional() })
  .strict();

const CreateProductInput = z
  .object({
    name: zName,
    description: zDescription.nullable().optional(),
    categoryId: zObjectId,
    slug: zSlug.optional(),
    price: zPrice,
    compareAtPrice: zPrice.nullable().optional(),
    cost: zMoneyTzs.nullable().optional(),
  })
  .strict();
const UpdateProductInput = CreateProductInput.partial()
  .extend({ printFee: zMoneyTzs.optional() })
  .strict();

const ColourInput = z.object({ name: zLocalizedText(40), family: zFamily, hex: zHex }).strict();
const UpdateColourInput = ColourInput.partial().strict();

const NewVariantInput = z
  .object({
    colourId: zObjectId,
    size: zSize,
    sku: zSku.optional(),
    price: zPrice.nullable().optional(),
    compareAtPrice: zPrice.nullable().optional(),
    cost: zMoneyTzs.nullable().optional(),
  })
  .strict();
const AddVariantsInput = z.array(NewVariantInput).min(1).max(MAX_VARIANTS_PER_CALL);
const UpdateVariantInput = NewVariantInput.pick({
  sku: true,
  price: true,
  compareAtPrice: true,
  cost: true,
})
  .extend({ lowStockThreshold: z.number().int().min(0).max(1000).nullable().optional() })
  .strict();

// --- errors -----------------------------------------------------------------------------------

function badField(field: string, message: string): AppError {
  return new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', { fields: { [field]: message } });
}

/** Refuses a change to something that comes from the POS. */
function posManaged(what: string): AppError {
  return new AppError(ErrorCode.POS_MANAGED, `${what} comes from the POS: change it there`);
}

/** Products from the POS or printed on a POS shirt: their sizes and colours come from the POS. */
export const fromPos = (p: Pick<ProductRecord, 'pos' | 'printBaseProductId'>): boolean =>
  Boolean(p.pos || p.printBaseProductId);

/**
 * Whether the POS has the product on sale: switched on there and priced. A printed design follows the
 * plain shirt it is printed on. Products not linked to the POS are always on sale as far as the POS goes.
 */
export async function posOnSale(product: ProductRecord, session?: ClientSession): Promise<boolean> {
  if (product.pos) return product.pos.active && product.pos.price >= 1;
  if (!product.printBaseProductId) return true;
  const base = await ProductModel.findById(
    product.printBaseProductId,
    { pos: 1 },
    session ? { session } : {},
  ).lean<Pick<ProductRecord, 'pos'>>();
  return Boolean(base?.pos?.active && base.pos.price >= 1);
}

/** A "was" price must be higher than the price it is shown next to. */
function checkCompareAt(compareAt: number | null | undefined, price: number, field: string): void {
  if (compareAt != null && compareAt <= price) throw badField(field, 'must be more than the price');
}

/**
 * Runs `fn` again when a unique index refused a slug or SKU that a parallel request took between our
 * check and our write. The next attempt sees it and picks another (or reports it as taken).
 */
async function retryOnRace<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const dup = duplicateKeyOn(err);
      const retryable =
        dup?.collection === 'product_slugs' ||
        (dup?.collection === 'categories' && dup.index === 'slug_1') ||
        (dup?.collection === 'variants' && dup.index === 'sku_1');
      if (!retryable || attempt >= 5) throw mapDuplicate(err);
    }
  }
}

function mapDuplicate(err: unknown): unknown {
  const dup = duplicateKeyOn(err);
  if (dup?.collection === 'variants' && dup.index === 'sku_1') {
    return new AppError(ErrorCode.SKU_TAKEN, 'Another variant already has this SKU');
  }
  if (dup?.collection === 'variants') {
    return new AppError(ErrorCode.VARIANT_EXISTS, 'This size and colour already exist');
  }
  if (dup?.collection === 'product_slugs' || dup?.collection === 'categories') {
    return new AppError(ErrorCode.SLUG_TAKEN, 'This slug is already used');
  }
  return err;
}

export const lowerNames = (name: LocalizedText): LocalizedText => ({
  sw: name.sw.toLowerCase(),
  en: name.en.toLowerCase(),
});

// --- categories -------------------------------------------------------------------------------

/** Storefront: active categories in order. Staff: all of them. */
export async function listCategories(options: {
  includeInactive: boolean;
}): Promise<CategoryRecord[]> {
  return CategoryModel.find(options.includeInactive ? {} : { active: true })
    .sort({ sortOrder: 1, _id: 1 })
    .lean<CategoryRecord[]>();
}

async function freeCategorySlug(
  base: string,
  session: ClientSession,
  exceptId?: Types.ObjectId,
): Promise<string> {
  const taken = await CategoryModel.find(
    { slug: slugFamilyRegex(base), ...(exceptId ? { _id: { $ne: exceptId } } : {}) },
    { slug: 1 },
    { session },
  ).lean<{ slug: string }[]>();
  return firstFreeSlug(
    base,
    taken.map((t) => t.slug),
  );
}

async function assertCategorySlugFree(
  slug: string,
  session: ClientSession,
  exceptId?: Types.ObjectId,
): Promise<void> {
  const other = await CategoryModel.exists({
    slug,
    ...(exceptId ? { _id: { $ne: exceptId } } : {}),
  }).session(session);
  if (other) throw new AppError(ErrorCode.SLUG_TAKEN, 'Another category has this slug');
}

export async function createCategory(actor: Actor, rawInput: unknown): Promise<CategoryRecord> {
  const input = parseInput(CreateCategoryInput, rawInput);
  if (posConnected()) {
    throw new AppError(ErrorCode.POS_MANAGED, 'Categories come from the POS: add them there');
  }
  return retryOnRace(() =>
    withTransaction(async (session) => {
      let slug: string;
      if (input.slug) {
        await assertCategorySlugFree(input.slug, session);
        slug = input.slug;
      } else {
        slug = await freeCategorySlug(slugify(input.name.en, 'category'), session);
      }
      const _id = new Types.ObjectId();
      const image = await categoryImage(_id, input.imageUploadId ?? null, null, session);
      const [doc] = await CategoryModel.create(
        [
          {
            _id,
            name: input.name,
            slug,
            sortOrder: input.sortOrder ?? 0,
            active: true,
            description: input.description ?? null,
            ...image,
          },
        ],
        { session },
      );
      const category = doc!.toObject<CategoryRecord>();
      await recordAudit(
        {
          actor,
          action: 'category.create',
          entityType: CATEGORY_ENTITY,
          entityId: category._id,
          after: auditSnapshot(category),
        },
        session,
      );
      return category;
    }),
  );
}

/** The image fields of a category after setting its image (null removes it). */
async function categoryImage(
  categoryId: Types.ObjectId,
  uploadId: string | null,
  previous: Types.ObjectId | null,
  session: ClientSession,
): Promise<Pick<CategoryRecord, 'imageUploadId' | 'imageKey' | 'imageThumbnailKey'>> {
  const image = await replaceImage(
    {
      uploadId,
      purpose: UploadPurpose.CATEGORY_IMAGE,
      owner: { type: CATEGORY_ENTITY, id: categoryId.toHexString() },
      previous,
    },
    session,
  );
  return imageColumns('image', image);
}

/** Renaming keeps the slug unless a new one is given, so links keep working. */
export async function updateCategory(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<CategoryRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateCategoryInput, rawInput);
  return retryOnRace(() =>
    withTransaction(async (session) => {
      const before = await CategoryModel.findById(id, null, { session }).lean<CategoryRecord>();
      if (!before) throw notFound('Category');
      if (Object.keys(input).length === 0) return before;
      // A POS category's name and on/off are the POS's: sending them unchanged is fine (the form sends all).
      if (before.posCategoryId) {
        const renamed =
          input.name !== undefined &&
          (input.name.sw !== before.name.sw || input.name.en !== before.name.en);
        if (renamed) throw posManaged('The name');
        if (input.active !== undefined && input.active !== before.active) {
          throw posManaged('Its on/off switch');
        }
        delete input.name;
        delete input.active;
      }
      if (input.slug && input.slug !== before.slug) {
        await assertCategorySlugFree(input.slug, session, id);
      }
      const { imageUploadId, ...fields } = input;
      const set: Record<string, unknown> = { ...fields };
      if (imageUploadId !== undefined) {
        Object.assign(
          set,
          await categoryImage(id, imageUploadId, before.imageUploadId ?? null, session),
        );
      }
      const after = (await CategoryModel.findOneAndUpdate(
        { _id: id },
        { $set: set },
        { returnDocument: 'after', session },
      ).lean<CategoryRecord>())!;
      await recordChange(
        {
          actor,
          action: 'category.update',
          entityType: CATEGORY_ENTITY,
          entityId: id,
          before,
          after,
        },
        session,
      );
      return after;
    }),
  );
}

async function requireCategory(id: string, session: ClientSession): Promise<Types.ObjectId> {
  const categoryId = new Types.ObjectId(id);
  if (!(await CategoryModel.exists({ _id: categoryId }).session(session))) {
    throw badField('categoryId', 'is not a known category');
  }
  return categoryId;
}

// --- product slugs ----------------------------------------------------------------------------

/**
 * Gives `productId` the slug `wanted` (refused if another product has or had it), or the first free
 * one made from `base`. Old slugs stay in product_slugs, so they keep pointing at their product.
 */
export async function takeProductSlug(
  productId: Types.ObjectId,
  wanted: string | null,
  base: string,
  session: ClientSession,
): Promise<string> {
  if (wanted) {
    const existing = await ProductSlugModel.findById(wanted, null, { session }).lean<{
      productId: Types.ObjectId;
    }>();
    if (existing && !existing.productId.equals(productId)) {
      throw new AppError(ErrorCode.SLUG_TAKEN, 'Another product has or had this slug');
    }
    if (!existing) await ProductSlugModel.create([{ _id: wanted, productId }], { session });
    return wanted;
  }
  const taken = await ProductSlugModel.find(
    { _id: slugFamilyRegex(base) },
    { _id: 1 },
    { session },
  ).lean<{ _id: string }[]>();
  const slug = firstFreeSlug(
    base,
    taken.map((t) => t._id),
  );
  await ProductSlugModel.create([{ _id: slug, productId }], { session });
  return slug;
}

/** Every slug of each product, newest first, in one query (for the DataLoader). */
export async function slugsOfProducts(productIds: readonly string[]): Promise<string[][]> {
  const rows = await ProductSlugModel.find({
    productId: { $in: productIds.map((id) => new Types.ObjectId(id)) },
  })
    .sort({ createdAt: -1, _id: 1 })
    .lean<{ _id: string; productId: Types.ObjectId }[]>();
  const byProduct = new Map<string, string[]>();
  for (const row of rows) {
    const key = row.productId.toHexString();
    byProduct.set(key, [...(byProduct.get(key) ?? []), row._id]);
  }
  return productIds.map((id) => byProduct.get(id) ?? []);
}

/** The product's earlier slugs, newest first (they still open the product). */
export async function previousSlugs(product: ProductRecord): Promise<string[]> {
  const [slugs] = await slugsOfProducts([product._id.toHexString()]);
  return slugs!.filter((s) => s !== product.slug);
}

// --- products ---------------------------------------------------------------------------------

async function loadProduct(id: Types.ObjectId, session: ClientSession): Promise<ProductRecord> {
  const product = await ProductModel.findById(id, null, { session }).lean<ProductRecord>();
  if (!product) throw notFound('Product');
  return product;
}

/** Recomputes the summary of active variants (prices, sizes, colours) the storefront filters on. */
export async function refreshSummary(
  productId: Types.ObjectId,
  session: ClientSession,
): Promise<ProductRecord> {
  const product = await loadProduct(productId, session);
  const variants = await VariantModel.find({ productId, active: true }, null, {
    session,
  }).lean<VariantRecord[]>();
  const prices = variants.map((v) => v.price ?? product.price);
  const colourIds = new Set(variants.map((v) => v.colourId.toHexString()));
  const usedColours = product.colours.filter((c) => colourIds.has(c._id.toHexString()));
  return (await ProductModel.findOneAndUpdate(
    { _id: productId },
    {
      $set: {
        minPrice: prices.length ? Math.min(...prices) : null,
        maxPrice: prices.length ? Math.max(...prices) : null,
        sizes: SIZES.filter((s) => variants.some((v) => v.size === s)),
        colourIds: usedColours.map((c) => c._id),
        colourFamilies: [...new Set(usedColours.map((c) => c.family))],
      },
    },
    { returnDocument: 'after', session },
  ).lean<ProductRecord>())!;
}

/** What `product` lacks to be published (empty: nothing). See assertPublishable. */
export async function publishMissing(
  product: ProductRecord,
  session: ClientSession,
  options: { checkCategory: boolean },
): Promise<string[]> {
  const missing: string[] = [];
  if (options.checkCategory) {
    const category = product.categoryId
      ? await CategoryModel.findById(product.categoryId, { active: 1 }, { session }).lean<{
          active: boolean;
        }>()
      : null;
    if (!category?.active) missing.push('activeCategory');
  }
  if (options.checkCategory && !(await posOnSale(product, session))) missing.push('posOnSale');
  if (product.minPrice === null) missing.push('activeVariant');
  const onSale = new Set(product.colourIds.map((id) => id.toHexString()));
  if (!product.colours.some((c) => onSale.has(c._id.toHexString()) && c.photos.length > 0)) {
    missing.push('photo');
  }
  return missing;
}

/**
 * A product can be published only with an active variant and a photo of a colour that is on sale;
 * when publishing, its category must also be active and the POS must have it on sale. A published
 * product must keep the first two, so a change that removes them is refused (the transaction rolls
 * back).
 */
async function assertPublishable(
  product: ProductRecord,
  session: ClientSession,
  options: { checkCategory: boolean },
): Promise<void> {
  const missing = await publishMissing(product, session, options);
  if (missing.length) {
    throw new AppError(
      ErrorCode.PRODUCT_INCOMPLETE,
      'A published product needs an active variant and a photo (and the POS to have it on sale)',
      { missing },
    );
  }
}

/** After any change: a published product must still be complete. */
async function keepPublishable(product: ProductRecord, session: ClientSession): Promise<void> {
  if (product.status === ProductStatus.PUBLISHED) {
    await assertPublishable(product, session, { checkCategory: false });
  }
}

async function auditProductChange(
  actor: Actor,
  action: string,
  before: ProductRecord,
  after: ProductRecord,
  session: ClientSession,
): Promise<void> {
  await recordChange(
    { actor, action, entityType: PRODUCT_ENTITY, entityId: before._id, before, after },
    session,
  );
}

/** New products start as DRAFT, invisible to the storefront. */
export async function createProduct(actor: Actor, rawInput: unknown): Promise<ProductRecord> {
  if (posConnected()) {
    throw new AppError(
      ErrorCode.POS_MANAGED,
      'Products come from the POS: add them there (printed designs: createPrintedProduct)',
    );
  }
  const input = parseInput(CreateProductInput, rawInput);
  checkCompareAt(input.compareAtPrice, input.price, 'compareAtPrice');
  return retryOnRace(() =>
    withTransaction(async (session) => {
      const categoryId = await requireCategory(input.categoryId, session);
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
            price: input.price,
            compareAtPrice: input.compareAtPrice ?? null,
            cost: input.cost ?? null,
            sortName: lowerNames(input.name),
          },
        ],
        { session },
      );
      const product = doc!.toObject<ProductRecord>();
      await recordAudit(
        {
          actor,
          action: 'product.create',
          entityType: PRODUCT_ENTITY,
          entityId: _id,
          after: auditSnapshot(product),
        },
        session,
      );
      return product;
    }),
  );
}

/**
 * Changes product details and default prices (audited, rule 13). Renaming keeps the slug unless a
 * new one is given; the old slug keeps working.
 */
export async function updateProduct(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateProductInput, rawInput);
  return retryOnRace(() =>
    withTransaction(async (session) => {
      const before = await loadProduct(id, session);
      if (before.pos && input.name) throw posManaged('The name');
      if (fromPos(before) && input.price !== undefined) throw posManaged('The price');
      if (fromPos(before) && input.cost !== undefined) throw posManaged('The cost');
      if (input.categoryId && categoryFromPos(before)) {
        throw posManaged('The category');
      }
      if (input.printFee !== undefined && !before.printBaseProductId) {
        throw badField('printFee', 'only printed designs have a print fee');
      }
      const set: Record<string, unknown> = {};
      if (input.name) Object.assign(set, { name: input.name, sortName: lowerNames(input.name) });
      if (input.printFee !== undefined && input.printFee !== before.printFee) {
        const base = await loadProduct(before.printBaseProductId!, session);
        Object.assign(set, { printFee: input.printFee, price: base.price + input.printFee });
      }
      if (input.description !== undefined) set.description = input.description;
      if (input.categoryId) set.categoryId = await requireCategory(input.categoryId, session);
      if (input.price !== undefined) set.price = input.price;
      if (input.compareAtPrice !== undefined) set.compareAtPrice = input.compareAtPrice;
      if (input.cost !== undefined) set.cost = input.cost;
      if (input.compareAtPrice !== undefined || input.price !== undefined) {
        checkCompareAt(
          input.compareAtPrice === undefined ? before.compareAtPrice : input.compareAtPrice,
          input.price ?? before.price,
          'compareAtPrice',
        );
      }
      if (set.price !== undefined && input.compareAtPrice === undefined) {
        checkCompareAt(before.compareAtPrice, set.price as number, 'printFee');
      }
      if (input.slug && input.slug !== before.slug) {
        set.slug = await takeProductSlug(id, input.slug, input.slug, session);
      }
      if (Object.keys(set).length === 0) return before;

      await ProductModel.updateOne({ _id: id }, { $set: set }, { session });
      const after = await refreshSummary(id, session);
      await keepPublishable(after, session);
      await auditProductChange(actor, 'product.update', before, after, session);
      return after;
    }),
  );
}

export async function setProductStatus(
  actor: Actor,
  rawId: unknown,
  rawStatus: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawId);
  const status = parseInput(z.object({ status: z.enum(ProductStatus) }), {
    status: rawStatus,
  }).status;
  return withTransaction(async (session) => {
    const before = await loadProduct(id, session);
    if (before.status === status) return before;
    assertTransition(PRODUCT_TRANSITIONS, 'product', before.status, status);
    if (status === ProductStatus.PUBLISHED) {
      await assertPublishable(before, session, { checkCategory: true });
    }
    const after = await ProductModel.findOneAndUpdate(
      { _id: id, status: before.status },
      {
        $set: {
          status,
          ...(status === ProductStatus.PUBLISHED ? { publishedAt: new Date() } : {}),
        },
      },
      { returnDocument: 'after', session },
    ).lean<ProductRecord>();
    if (!after) {
      throw new AppError(ErrorCode.INVALID_STATUS_TRANSITION, 'The status changed meanwhile');
    }
    await auditProductChange(actor, 'product.status_change', before, after, session);
    return after;
  });
}

/** What publishReadyProducts did: how many it published, and each draft it left, with what it lacks. */
export interface PublishReadyResult {
  published: number;
  skipped: { product: ProductRecord; missing: string[] }[];
}

/** Most drafts one publishReadyProducts call looks at. */
const PUBLISH_READY_MAX = 500;

/**
 * Publishes every draft that can be: an active category, an active size, a photo of a colour on sale and
 * (for POS products) on sale in the POS. One transaction per product, each audited as a status change;
 * drafts that cannot be published are listed with what they lack.
 */
export async function publishReadyProducts(actor: Actor): Promise<PublishReadyResult> {
  const drafts = await ProductModel.find({ status: ProductStatus.DRAFT }, { _id: 1 })
    .sort({ _id: 1 })
    .limit(PUBLISH_READY_MAX)
    .lean<{ _id: Types.ObjectId }[]>();
  const result: PublishReadyResult = { published: 0, skipped: [] };
  for (const { _id } of drafts) {
    const outcome = await withTransaction(async (session) => {
      const before = await loadProduct(_id, session);
      if (before.status !== ProductStatus.DRAFT) return null;
      const missing = await publishMissing(before, session, { checkCategory: true });
      if (missing.length) return { product: before, missing };
      const after = (await ProductModel.findOneAndUpdate(
        { _id, status: ProductStatus.DRAFT },
        { $set: { status: ProductStatus.PUBLISHED, publishedAt: new Date() } },
        { returnDocument: 'after', session },
      ).lean<ProductRecord>())!;
      await auditProductChange(actor, 'product.status_change', before, after, session);
      return 'published' as const;
    });
    if (outcome === 'published') result.published += 1;
    else if (outcome) result.skipped.push(outcome);
  }
  return result;
}

// --- colours and photos -----------------------------------------------------------------------

function findColour(product: ProductRecord, colourId: Types.ObjectId): ProductColourRecord {
  const colour = product.colours.find((c) => c._id.equals(colourId));
  if (!colour) throw notFound('Colour');
  return colour;
}

function assertColourNameFree(
  product: ProductRecord,
  name: LocalizedText,
  exceptId?: Types.ObjectId,
): void {
  const clash = product.colours.some(
    (c) =>
      !(exceptId && c._id.equals(exceptId)) &&
      (c.name.en.toLowerCase() === name.en.toLowerCase() ||
        c.name.sw.toLowerCase() === name.sw.toLowerCase()),
  );
  if (clash) throw badField('name', 'this product already has a colour with this name');
}

export async function addProductColour(
  actor: Actor,
  rawProductId: unknown,
  rawInput: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawProductId, 'productId');
  const input = parseInput(ColourInput, rawInput);
  return withTransaction(async (session) => {
    const before = await loadProduct(id, session);
    if (fromPos(before)) throw posManaged('The colours');
    if (before.colours.length >= MAX_COLOURS_PER_PRODUCT) {
      throw badField('productId', `a product can have at most ${MAX_COLOURS_PER_PRODUCT} colours`);
    }
    assertColourNameFree(before, input.name);
    const after = (await ProductModel.findOneAndUpdate(
      { _id: id },
      { $push: { colours: { _id: new Types.ObjectId(), ...input, photos: [] } } },
      { returnDocument: 'after', session },
    ).lean<ProductRecord>())!;
    await auditProductChange(actor, 'product.colour_add', before, after, session);
    return after;
  });
}

export async function updateProductColour(
  actor: Actor,
  rawProductId: unknown,
  rawColourId: unknown,
  rawInput: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawProductId, 'productId');
  const colourId = toObjectId(rawColourId, 'colourId');
  const input = parseInput(UpdateColourInput, rawInput);
  return withTransaction(async (session) => {
    const before = await loadProduct(id, session);
    findColour(before, colourId);
    if (fromPos(before)) throw posManaged('The colour');
    if (input.name) assertColourNameFree(before, input.name, colourId);
    const set = Object.fromEntries(
      Object.entries(input)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [`colours.$[c].${k}`, v]),
    );
    if (Object.keys(set).length === 0) return before;
    await ProductModel.updateOne(
      { _id: id },
      { $set: set },
      { arrayFilters: [{ 'c._id': colourId }], session },
    );
    const after = await refreshSummary(id, session);
    await auditProductChange(actor, 'product.colour_update', before, after, session);
    return after;
  });
}

/**
 * Sets a colour's photos, in order. Each must be a READY PRODUCT_PHOTO upload not used elsewhere;
 * photos taken off this colour (and not used by another colour of the product) are freed for cleanup.
 */
export async function setColourPhotos(
  actor: Actor,
  rawProductId: unknown,
  rawColourId: unknown,
  rawUploadIds: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawProductId, 'productId');
  const colourId = toObjectId(rawColourId, 'colourId');
  const uploadIds = parseInput(
    z.object({
      uploadIds: z
        .array(zObjectId)
        .max(MAX_PHOTOS_PER_COLOUR)
        .refine((ids) => new Set(ids).size === ids.length, { message: 'has the same photo twice' }),
    }),
    { uploadIds: rawUploadIds },
  ).uploadIds;
  const owner = { type: PRODUCT_ENTITY, id: id.toHexString() };

  return withTransaction(async (session) => {
    const before = await loadProduct(id, session);
    const colour = findColour(before, colourId);
    const photos: ProductPhotoRecord[] = [];
    for (const uploadId of uploadIds) {
      const upload = await attachUpload(
        { uploadId, purpose: UploadPurpose.PRODUCT_PHOTO, owner },
        session,
      );
      const large = upload.variants.find((v) => v.name === 'large');
      photos.push({
        uploadId: upload._id,
        key: variantKey(upload, 'large')!,
        thumbnailKey: variantKey(upload, 'thumb')!,
        width: large?.width ?? upload.width ?? 0,
        height: large?.height ?? upload.height ?? 0,
      });
    }

    const keep = new Set(uploadIds);
    const usedElsewhere = new Set(
      before.colours
        .filter((c) => !c._id.equals(colourId))
        .flatMap((c) => c.photos.map((p) => p.uploadId.toHexString())),
    );
    for (const old of colour.photos) {
      const hex = old.uploadId.toHexString();
      if (!keep.has(hex) && !usedElsewhere.has(hex)) await detachUpload(old.uploadId, session);
    }

    const after = (await ProductModel.findOneAndUpdate(
      { _id: id },
      { $set: { 'colours.$[c].photos': photos } },
      { arrayFilters: [{ 'c._id': colourId }], returnDocument: 'after', session },
    ).lean<ProductRecord>())!;
    await keepPublishable(after, session);
    await auditProductChange(actor, 'product.photos_set', before, after, session);
    return after;
  });
}

// --- variants ---------------------------------------------------------------------------------

const SIZE_LABEL: Record<Size, string> = {
  S: 'S',
  M: 'M',
  L: 'L',
  XL: 'XL',
  XXL: 'XXL',
  XXXL: '3XL',
};

function skuPart(text: string, max: number): string {
  const part = foldAccents(text)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, max);
  return part || 'X';
}

/** e.g. "CLASSICTEE-BLACK-3XL" */
function suggestedSku(product: ProductRecord, colour: ProductColourRecord, size: Size): string {
  return `${skuPart(product.slug, 12)}-${skuPart(colour.name.en, 8)}-${SIZE_LABEL[size]}`;
}

/** SKUs (from `candidates`) that already exist, read inside the transaction. */
async function existingSkus(candidates: string[], session: ClientSession): Promise<Set<string>> {
  const rows = await VariantModel.find({ sku: { $in: candidates } }, { sku: 1 }, { session }).lean<
    { sku: string }[]
  >();
  return new Set(rows.map((r) => r.sku));
}

/**
 * Adds size/colour variants. A SKU left out is suggested ("CLASSICTEE-BLACK-M", then -2, -3 if
 * taken). Price fields left out use the product's.
 */
export async function addVariants(
  actor: Actor,
  rawProductId: unknown,
  rawVariants: unknown,
): Promise<ProductRecord> {
  const id = toObjectId(rawProductId, 'productId');
  const inputs = parseInput(z.object({ variants: AddVariantsInput }), {
    variants: rawVariants,
  }).variants;

  return retryOnRace(() =>
    withTransaction(async (session) => {
      const product = await loadProduct(id, session);
      if (fromPos(product)) throw posManaged('The sizes and colours');
      const existing = await VariantModel.find(
        { productId: id },
        { colourId: 1, size: 1 },
        {
          session,
        },
      ).lean<Pick<VariantRecord, 'colourId' | 'size'>[]>();
      const combos = new Set(existing.map((v) => `${v.colourId.toHexString()}:${v.size}`));

      const explicit = inputs.flatMap((v) => (v.sku ? [v.sku] : []));
      if (new Set(explicit).size !== explicit.length) {
        throw badField('variants', 'the same SKU is used twice');
      }
      if ((await existingSkus(explicit, session)).size > 0) {
        throw new AppError(ErrorCode.SKU_TAKEN, 'Another variant already has this SKU');
      }
      const reserved = new Set(explicit);

      // Stock starts at zero (schema defaults); only the stock service changes it.
      const docs: Omit<
        VariantRecord,
        '_id' | 'createdAt' | 'updatedAt' | 'onHand' | 'reserved' | 'lowStockThreshold'
      >[] = [];
      for (const [i, v] of inputs.entries()) {
        const colourId = new Types.ObjectId(v.colourId);
        const colour = product.colours.find((c) => c._id.equals(colourId));
        if (!colour) throw badField(`variants.${i}.colourId`, 'is not a colour of this product');
        const combo = `${v.colourId}:${v.size}`;
        if (combos.has(combo)) {
          throw new AppError(ErrorCode.VARIANT_EXISTS, `${v.size} in this colour already exists`, {
            index: i,
          });
        }
        combos.add(combo);
        checkCompareAt(v.compareAtPrice, v.price ?? product.price, `variants.${i}.compareAtPrice`);

        let sku = v.sku;
        if (!sku) {
          const base = suggestedSku(product, colour, v.size);
          const family = [base, ...Array.from({ length: 20 }, (_, n) => `${base}-${n + 2}`)];
          const taken = await existingSkus(family, session);
          sku = family.find((s) => !taken.has(s) && !reserved.has(s));
          if (!sku) throw badField(`variants.${i}.sku`, 'give a SKU: no suggestion is free');
        }
        reserved.add(sku);
        docs.push({
          productId: id,
          colourId,
          size: v.size,
          sku,
          price: v.price ?? null,
          compareAtPrice: v.compareAtPrice ?? null,
          cost: v.cost ?? null,
          active: true,
        });
      }

      const created = await VariantModel.insertMany(docs, { session });
      for (const doc of created) {
        await recordAudit(
          {
            actor,
            action: 'variant.create',
            entityType: VARIANT_ENTITY,
            entityId: doc._id,
            after: auditSnapshot(doc.toObject()),
          },
          session,
        );
      }
      return refreshSummary(id, session);
    }),
  );
}

async function loadVariant(id: Types.ObjectId, session: ClientSession): Promise<VariantRecord> {
  const variant = await VariantModel.findById(id, null, { session }).lean<VariantRecord>();
  if (!variant) throw notFound('Variant');
  return variant;
}

async function saveVariant(
  actor: Actor,
  before: VariantRecord,
  set: Record<string, unknown>,
  session: ClientSession,
): Promise<VariantView> {
  if (Object.keys(set).length === 0) {
    return { variant: before, product: await loadProduct(before.productId, session) };
  }
  const variant = (await VariantModel.findOneAndUpdate(
    { _id: before._id },
    { $set: set },
    { returnDocument: 'after', session },
  ).lean<VariantRecord>())!;
  const product = await refreshSummary(before.productId, session);
  await keepPublishable(product, session);
  await recordChange(
    {
      actor,
      action: 'variant.update',
      entityType: VARIANT_ENTITY,
      entityId: before._id,
      before,
      after: variant,
    },
    session,
  );
  return { variant, product };
}

/** Changes a variant's SKU or price overrides (null goes back to the product's price). Audited. */
export async function updateVariant(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<VariantView> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateVariantInput, rawInput);
  return retryOnRace(() =>
    withTransaction(async (session) => {
      const before = await loadVariant(id, session);
      const product = await loadProduct(before.productId, session);
      if (before.posVariantId) {
        if (input.sku !== undefined) throw posManaged('The SKU');
        if (input.price !== undefined) throw posManaged('The price');
        if (input.cost !== undefined) throw posManaged('The cost');
      }
      const set: Record<string, unknown> = {};
      if (input.sku && input.sku !== before.sku) {
        if ((await existingSkus([input.sku], session)).size > 0) {
          throw new AppError(ErrorCode.SKU_TAKEN, 'Another variant already has this SKU');
        }
        set.sku = input.sku;
      }
      for (const field of ['price', 'compareAtPrice', 'cost', 'lowStockThreshold'] as const) {
        if (input[field] !== undefined) set[field] = input[field];
      }
      // Checked against the stored values for what is not being changed, as for products.
      if (input.compareAtPrice !== undefined || input.price !== undefined) {
        const compareAt =
          input.compareAtPrice === undefined ? before.compareAtPrice : input.compareAtPrice;
        const price = input.price === undefined ? before.price : input.price;
        checkCompareAt(compareAt, price ?? product.price, 'compareAtPrice');
      }
      return saveVariant(actor, before, set, session);
    }),
  );
}

/** Takes a variant off sale (or back on). Refused if it is the last one of a published product. */
export async function setVariantActive(
  actor: Actor,
  rawId: unknown,
  rawActive: unknown,
): Promise<VariantView> {
  const id = toObjectId(rawId);
  const active = parseInput(z.object({ active: z.boolean() }), { active: rawActive }).active;
  return withTransaction(async (session) => {
    const before = await loadVariant(id, session);
    return saveVariant(actor, before, before.active === active ? {} : { active }, session);
  });
}

// --- staff reads ------------------------------------------------------------------------------

const CatalogueListArgs = zPageArgs.extend({
  status: z.enum(ProductStatus).nullish(),
  categoryId: zObjectId.nullish(),
  search: zSearch.nullish(),
});

/** Staff: every product, newest first, with optional filters. */
export async function listCatalogueProducts(rawArgs: unknown): Promise<Connection<ProductRecord>> {
  const args = parseInput(CatalogueListArgs, rawArgs);
  const filter: Record<string, unknown> = {};
  if (args.status) filter.status = args.status;
  if (args.categoryId) filter.categoryId = new Types.ObjectId(args.categoryId);
  if (args.search) filter.$text = { $search: args.search };
  return newestFirst(ProductModel, filter, args);
}

export async function getCatalogueProduct(rawId: unknown): Promise<ProductRecord> {
  const product = await ProductModel.findById(toObjectId(rawId)).lean<ProductRecord>();
  if (!product) throw notFound('Product');
  return product;
}

// --- storefront reads -------------------------------------------------------------------------

const zLanguage = z.enum(['SW', 'EN']);

const PublicListArgs = zPageArgs.extend({
  filter: z
    .object({
      search: zSearch.nullish(),
      categoryId: zObjectId.nullish(),
      sizes: z.array(zSize).max(SIZES.length).nullish(),
      colours: z.array(zFamily).max(COLOUR_FAMILIES.length).nullish(),
      minPrice: zMoneyTzs.nullish(),
      maxPrice: zMoneyTzs.nullish(),
      inStock: z.boolean().nullish(),
    })
    .strict()
    .nullish(),
  sort: z.enum(ProductSort).default(ProductSort.NEWEST),
  language: zLanguage.default('SW'),
});

function publicSort(
  sort: ProductSort,
  language: 'SW' | 'EN',
): { spec: KeysetSort; key: string; valueOf: (p: ProductRecord) => SortValue } {
  switch (sort) {
    case ProductSort.PRICE_LOW_HIGH:
      return { spec: { field: 'minPrice', direction: 1 }, key: sort, valueOf: (p) => p.minPrice! };
    case ProductSort.PRICE_HIGH_LOW:
      return { spec: { field: 'minPrice', direction: -1 }, key: sort, valueOf: (p) => p.minPrice! };
    case ProductSort.NAME: {
      const lang = languageOf(language);
      return {
        spec: { field: `sortName.${lang}`, direction: 1 },
        key: `${sort}:${lang}`,
        valueOf: (p) => p.sortName[lang],
      };
    }
    default:
      return {
        spec: { field: 'publishedAt', direction: -1 },
        key: ProductSort.NEWEST,
        valueOf: (p) => p.publishedAt!,
      };
  }
}

/** Ids of the categories the storefront shows. */
async function activeCategoryIds(): Promise<Types.ObjectId[]> {
  const rows = await CategoryModel.find({ active: true }, { _id: 1 }).lean<
    { _id: Types.ObjectId }[]
  >();
  return rows.map((r) => r._id);
}

const emptyConnection = <T>(): Connection<T> => ({
  edges: [],
  pageInfo: { hasNextPage: false, endCursor: null },
});

/**
 * Storefront list: only PUBLISHED products in active categories. Search, filters (category, sizes,
 * colour groups, price range: a product matches if any of its prices is in the range) and sorting,
 * with cursor pagination for every sort.
 */
export async function listPublicProducts(rawArgs: unknown): Promise<Connection<ProductRecord>> {
  const args = parseInput(PublicListArgs, rawArgs);
  const f = args.filter ?? {};
  let categories = await activeCategoryIds();
  if (f.categoryId) {
    categories = categories.filter((c) => c.toHexString() === f.categoryId);
    if (!categories.length) return emptyConnection();
  }

  const filter: Record<string, unknown> = {
    status: ProductStatus.PUBLISHED,
    categoryId: { $in: categories },
  };
  if (f.search) filter.$text = { $search: f.search };
  if (f.sizes?.length) filter.sizes = { $in: f.sizes };
  if (f.colours?.length) filter.colourFamilies = { $in: f.colours };
  if (f.minPrice != null) filter.maxPrice = { $gte: f.minPrice };
  if (f.maxPrice != null) filter.minPrice = { $lte: f.maxPrice };
  if (f.inStock) filter._id = { $in: await inStockProductIds() };

  const sort = publicSort(args.sort, args.language);
  Object.assign(filter, keysetAfterFilter(sort.spec, sort.key, args.after));
  const rows = await ProductModel.find(filter)
    .sort(keysetSortSpec(sort.spec))
    .limit(args.first + 1)
    .lean<ProductRecord[]>();
  return toKeysetConnection(rows, args.first, sort.key, sort.valueOf);
}

/**
 * Storefront product page by slug, current or old (compare `slug` to redirect old links). Null for
 * an unknown slug, or a product that is not published or whose category is hidden.
 */
export async function getPublicProduct(rawSlug: unknown): Promise<ProductRecord | null> {
  const parsed = z.string().trim().toLowerCase().max(200).safeParse(rawSlug);
  if (!parsed.success) return null;
  const owner = await ProductSlugModel.findById(parsed.data).lean<{ productId: Types.ObjectId }>();
  if (!owner) return null;
  const product = await ProductModel.findOne({
    _id: owner.productId,
    status: ProductStatus.PUBLISHED,
  }).lean<ProductRecord>();
  if (!product) return null;
  if (!product.categoryId) return null;
  const visible = await CategoryModel.exists({ _id: product.categoryId, active: true });
  return visible ? product : null;
}

/**
 * The products among `ids` that buyers can see (published, in an active category), by id (hex). The
 * same rule as getPublicProduct. Pass `session` inside a transaction.
 */
export async function publicProductsByIds(
  ids: readonly Types.ObjectId[],
  session?: ClientSession,
): Promise<Map<string, ProductRecord>> {
  const options = session ? { session } : {};
  const products = await ProductModel.find(
    { _id: { $in: ids }, status: ProductStatus.PUBLISHED },
    null,
    options,
  ).lean<ProductRecord[]>();
  const active = new Set(
    (
      await CategoryModel.find(
        {
          _id: { $in: products.flatMap((p) => (p.categoryId ? [p.categoryId] : [])) },
          active: true,
        },
        { _id: 1 },
        options,
      ).lean()
    ).map((c) => c._id.toHexString()),
  );
  return new Map(
    products
      .filter((p) => p.categoryId !== null && active.has(p.categoryId.toHexString()))
      .map((p) => [p._id.toHexString(), p]),
  );
}

/** All variants of a product, ordered by colour (as on the product) then size. */
export function orderVariants(product: ProductRecord, variants: VariantRecord[]): VariantRecord[] {
  const colourIndex = new Map(product.colours.map((c, i) => [c._id.toHexString(), i]));
  return [...variants].sort(
    (a, b) =>
      (colourIndex.get(a.colourId.toHexString()) ?? 99) -
        (colourIndex.get(b.colourId.toHexString()) ?? 99) ||
      SIZES.indexOf(a.size) - SIZES.indexOf(b.size),
  );
}

// --- for sale (cart and checkout) -------------------------------------------------------------

export interface SaleView extends VariantView {
  /** Can be bought now: active variant of a published product in an active category. */
  sellable: boolean;
}

/**
 * The variants with their products and whether each can be bought now, by variant id (hex). The
 * same visibility rule as the public product pages. Unknown ids are left out. Pass `session` inside
 * a transaction.
 */
export async function loadSaleViews(
  variantIds: readonly Types.ObjectId[],
  session?: ClientSession,
): Promise<Map<string, SaleView>> {
  const options = session ? { session } : {};
  const variants = await VariantModel.find({ _id: { $in: variantIds } }, null, options).lean<
    VariantRecord[]
  >();
  const productIds = [...new Set(variants.map((v) => v.productId.toHexString()))].map(
    (id) => new Types.ObjectId(id),
  );
  const products = await ProductModel.find({ _id: { $in: productIds } }, null, options).lean<
    ProductRecord[]
  >();
  const categoryIds = [
    ...new Set(products.flatMap((p) => (p.categoryId ? [p.categoryId.toHexString()] : []))),
  ].map((id) => new Types.ObjectId(id));
  const activeCategories = new Set(
    (
      await CategoryModel.find(
        { _id: { $in: categoryIds }, active: true },
        { _id: 1 },
        options,
      ).lean<{ _id: Types.ObjectId }[]>()
    ).map((c) => c._id.toHexString()),
  );
  const productById = new Map(products.map((p) => [p._id.toHexString(), p]));
  const views = new Map<string, SaleView>();
  for (const variant of variants) {
    const product = productById.get(variant.productId.toHexString());
    if (!product) continue;
    views.set(variant._id.toHexString(), {
      variant,
      product,
      sellable:
        variant.active &&
        product.status === ProductStatus.PUBLISHED &&
        !product.posOffSale &&
        product.categoryId !== null &&
        activeCategories.has(product.categoryId.toHexString()),
    });
  }
  return views;
}
