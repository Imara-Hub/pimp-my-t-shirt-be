import mongoose, { Schema, type Types } from 'mongoose';
import {
  COLOUR_FAMILIES,
  ProductStatus,
  SIZES,
  type ColourFamily,
  type Size,
} from '../../shared/catalogue.js';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';

// --- categories -------------------------------------------------------------------------------

export interface CategoryRecord {
  _id: Types.ObjectId;
  name: LocalizedText;
  slug: string;
  /** Lower comes first. */
  sortOrder: number;
  /** Products in an inactive category are hidden from the storefront. */
  active: boolean;
  /** A short line for the category tile and page header. */
  description: LocalizedText | null;
  /** The CATEGORY_IMAGE upload in use and the public keys of its WebP versions. */
  imageUploadId: Types.ObjectId | null;
  imageKey: string | null;
  imageThumbnailKey: string | null;
  /**
   * The POS category it mirrors: name and on/off come from the POS (POS_MANAGED here); only the
   * picture, description, slug and order are set online. Null for a category made here.
   */
  posCategoryId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const categorySchema = new Schema<CategoryRecord>(
  {
    name: { type: localizedTextSchema, required: true },
    slug: { type: String, required: true },
    sortOrder: { type: Number, required: true, default: 0 },
    active: { type: Boolean, required: true, default: true },
    description: { type: localizedTextSchema, default: null },
    imageUploadId: { type: Schema.Types.ObjectId, default: null },
    imageKey: { type: String, default: null },
    imageThumbnailKey: { type: String, default: null },
    posCategoryId: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);
categorySchema.index({ slug: 1 }, { unique: true });
categorySchema.index(
  { posCategoryId: 1 },
  { unique: true, partialFilterExpression: { posCategoryId: { $type: 'string' } } },
);
categorySchema.index({ active: 1, sortOrder: 1, _id: 1 });

export const CategoryModel = mongoose.model<CategoryRecord>(
  'Category',
  categorySchema,
  'categories',
);
export const CATEGORY_ENTITY = 'Category';

// --- products ---------------------------------------------------------------------------------

/** A PRODUCT_PHOTO upload in use, with the public keys of its WebP versions. */
export interface ProductPhotoRecord {
  uploadId: Types.ObjectId;
  key: string;
  thumbnailKey: string;
  width: number;
  height: number;
}

export interface ProductColourRecord {
  _id: Types.ObjectId;
  name: LocalizedText;
  family: ColourFamily;
  /** "#1a1a1a" */
  hex: string;
  /** In display order; the first is the main photo. */
  photos: ProductPhotoRecord[];
  /** The POS colour key (e.g. NAVY-BLUE) for colours that come from the POS; null otherwise. */
  posColourKey?: string | null;
}

/**
 * A product's link to its POS product: name, price, cost, sizes, colours and stock come from the
 * POS (the sync), and only the shop-window fields are edited online.
 */
export interface ProductPosLink {
  /** The POS product id. */
  productId: string;
  /** e.g. RN1 */
  code: string;
  /** e.g. ROUND_NECK */
  type: string;
  /** The POS category id: the product is in the online category linked to it. Null before categories. */
  categoryId: string | null;
  /** The POS name, as received (both languages use it). */
  name: string;
  /** The POS price as received; below 1 means not for sale (the online price stays the last valid one). */
  price: number;
  /** False: off sale in the POS, so off sale online. */
  active: boolean;
  syncedAt: Date;
}

export interface ProductRecord {
  _id: Types.ObjectId;
  name: LocalizedText;
  description: LocalizedText | null;
  /** Current slug. Every slug the product ever had is in product_slugs. */
  slug: string;
  /** Null for a product the POS sync made that staff have not placed in a category yet (a draft). */
  categoryId: Types.ObjectId | null;
  status: ProductStatus;
  /** Default prices in TZS for every variant; a variant may override them. */
  price: number;
  /** "Was" price; shown only when higher than the selling price. */
  compareAtPrice: number | null;
  /** Staff only (OWNER, MANAGER). */
  cost: number | null;
  colours: ProductColourRecord[];
  /** Set for products that come from the POS. */
  pos?: ProductPosLink | null;
  /**
   * Printed-on-demand design: the online id of the POS-linked plain product it is printed on. Its
   * sizes, colours and stock are the plain shirt's; its price is the plain price + printFee.
   */
  printBaseProductId?: Types.ObjectId | null;
  /** TZS added to the plain shirt's price for a printed-on-demand design. */
  printFee?: number | null;
  /**
   * True while the POS has it off sale (switched off or unpriced there, or its plain shirt is): the
   * storefront still shows it, as not available, and it cannot be bought. Kept up to date by the sync.
   */
  posOffSale?: boolean;
  /**
   * Retired: an earlier sync moved products off sale in the POS back to DRAFT and set this. The server
   * puts such products back on the storefront (as not available) when it starts (retireHiddenByPos).
   */
  hiddenByPos?: boolean;

  // Summary of the active variants, kept up to date by the service, for storefront filters and sorts.
  minPrice: number | null;
  maxPrice: number | null;
  sizes: Size[];
  colourIds: Types.ObjectId[];
  colourFamilies: ColourFamily[];
  /** Lower-case names for sorting by name. */
  sortName: LocalizedText;

  /** Last time the product was published (the storefront's "newest" order). */
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const photoSchema = new Schema<ProductPhotoRecord>(
  {
    uploadId: { type: Schema.Types.ObjectId, ref: 'Upload', required: true },
    key: { type: String, required: true },
    thumbnailKey: { type: String, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
  },
  { _id: false },
);

const colourSchema = new Schema<ProductColourRecord>({
  name: { type: localizedTextSchema, required: true },
  family: { type: String, enum: COLOUR_FAMILIES, required: true },
  hex: { type: String, required: true },
  photos: { type: [photoSchema], default: [] },
  posColourKey: { type: String, default: null },
});

const posLinkSchema = new Schema<ProductPosLink>(
  {
    productId: { type: String, required: true },
    code: { type: String, required: true },
    type: { type: String, required: true },
    categoryId: { type: String, default: null },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    active: { type: Boolean, required: true },
    syncedAt: { type: Date, required: true },
  },
  { _id: false },
);

const productSchema = new Schema<ProductRecord>(
  {
    name: { type: localizedTextSchema, required: true },
    description: { type: localizedTextSchema, default: null },
    slug: { type: String, required: true },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', default: null },
    status: {
      type: String,
      enum: Object.values(ProductStatus),
      required: true,
      default: ProductStatus.DRAFT,
    },
    price: { type: Number, required: true, min: 1 },
    compareAtPrice: { type: Number, default: null, min: 1 },
    cost: { type: Number, default: null, min: 0 },
    colours: { type: [colourSchema], default: [] },
    pos: { type: posLinkSchema, default: null },
    printBaseProductId: { type: Schema.Types.ObjectId, ref: 'Product', default: null },
    printFee: { type: Number, default: null, min: 0 },
    posOffSale: { type: Boolean, default: false },
    hiddenByPos: { type: Boolean, default: false },
    minPrice: { type: Number, default: null },
    maxPrice: { type: Number, default: null },
    sizes: { type: [String], enum: SIZES, default: [] },
    colourIds: { type: [Schema.Types.ObjectId], default: [] },
    colourFamilies: { type: [String], enum: COLOUR_FAMILIES, default: [] },
    sortName: { type: localizedTextSchema, required: true },
    publishedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
productSchema.index({ slug: 1 }, { unique: true });
// One index per storefront sort (rule 17); status first because only PUBLISHED is listed.
productSchema.index({ status: 1, publishedAt: -1, _id: -1 });
productSchema.index({ status: 1, minPrice: 1, _id: 1 });
productSchema.index({ status: 1, 'sortName.sw': 1, _id: 1 });
productSchema.index({ status: 1, 'sortName.en': 1, _id: 1 });
productSchema.index({ categoryId: 1, status: 1 });
// The sync finds the online product of each POS product, and the designs printed on it.
productSchema.index(
  { 'pos.productId': 1 },
  { unique: true, partialFilterExpression: { 'pos.productId': { $type: 'string' } } },
);
productSchema.index({ printBaseProductId: 1 }, { sparse: true });
productSchema.index(
  { 'name.sw': 'text', 'name.en': 'text', 'description.sw': 'text', 'description.en': 'text' },
  {
    name: 'product_search',
    // Swahili has no stemmer in MongoDB, so no language rules for either: plain word matching.
    default_language: 'none',
    weights: { 'name.sw': 5, 'name.en': 5, 'description.sw': 1, 'description.en': 1 },
  },
);

export const ProductModel = mongoose.model<ProductRecord>('Product', productSchema, 'products');
export const PRODUCT_ENTITY = 'Product';

/**
 * Every slug a product has had, so old links keep working and a slug is never given to another
 * product. _id is the slug itself, so the unique index makes taking one atomic.
 */
export interface ProductSlugRecord {
  _id: string;
  productId: Types.ObjectId;
  createdAt: Date;
}

const productSlugSchema = new Schema<ProductSlugRecord>(
  {
    _id: { type: String, required: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);
productSlugSchema.index({ productId: 1 });

export const ProductSlugModel = mongoose.model<ProductSlugRecord>(
  'ProductSlug',
  productSlugSchema,
  'product_slugs',
);

// --- variants ---------------------------------------------------------------------------------

/**
 * One size in one colour. Its own collection (not inside the product) so Feature 6 can change its
 * stock with one atomic update. Never deleted: orders keep pointing at it.
 */
export interface VariantRecord {
  _id: Types.ObjectId;
  productId: Types.ObjectId;
  colourId: Types.ObjectId;
  size: Size;
  /** Upper case, unique across all variants ever created. */
  sku: string;
  /** Overrides of the product's prices; null means "use the product's". */
  price: number | null;
  compareAtPrice: number | null;
  cost: number | null;
  active: boolean;
  /**
   * Online stock (rule 4): `onHand` is on the shelf for online sales, `reserved` is held for orders;
   * available = onHand - reserved. Changed only by the stock service (rule 5), never by catalogue edits.
   */
  onHand: number;
  reserved: number;
  /** "Low stock" at or below this many available; null uses the shop-wide setting. */
  lowStockThreshold: number | null;
  /**
   * The POS variant this one sells (for a printed design: the plain shirt it is printed on). Its stock
   * is the POS's, written by the sync; the POS SKU is what online orders hold in the POS.
   */
  posVariantId?: string | null;
  posSku?: string | null;
  /**
   * The POS's stockVersion of the numbers copied here: numbers with a lower or equal version (an
   * older answer arriving late) are ignored.
   */
  posStockVersion?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

const variantSchema = new Schema<VariantRecord>(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
    colourId: { type: Schema.Types.ObjectId, required: true },
    size: { type: String, enum: SIZES, required: true },
    sku: { type: String, required: true },
    price: { type: Number, default: null, min: 1 },
    compareAtPrice: { type: Number, default: null, min: 1 },
    cost: { type: Number, default: null, min: 0 },
    active: { type: Boolean, required: true, default: true },
    onHand: { type: Number, required: true, default: 0, min: 0 },
    reserved: { type: Number, required: true, default: 0, min: 0 },
    lowStockThreshold: { type: Number, default: null, min: 0 },
    posVariantId: { type: String, default: null },
    posSku: { type: String, default: null },
    posStockVersion: { type: Number, default: null },
  },
  { timestamps: true, versionKey: false },
);
variantSchema.index({ sku: 1 }, { unique: true });
// Low-stock list and the storefront in-stock filter scan active variants.
variantSchema.index({ active: 1, productId: 1 });
variantSchema.index({ productId: 1, colourId: 1, size: 1 }, { unique: true });
// The sync writes every online variant selling a POS variant (the plain one and its printed designs).
variantSchema.index({ posVariantId: 1 }, { sparse: true });

export const VariantModel = mongoose.model<VariantRecord>('Variant', variantSchema, 'variants');
export const VARIANT_ENTITY = 'Variant';

/** A variant with its product, which holds the default prices. What the variant resolvers get. */
export interface VariantView {
  variant: VariantRecord;
  product: ProductRecord;
}
