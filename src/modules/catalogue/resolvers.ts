import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import type { GraphQLContext } from '../../graphql/context.js';
import { actorFrom } from '../../graphql/require-staff.js';
import { publicUrlOf } from '../uploads/service.js';
import type { CategoryRecord, ProductRecord, VariantRecord } from './model.js';
import { shownCompareAt, variantCompareAt, variantCost, variantPrice } from './pricing.js';
import { availableOf, isFewLeft, isLowStock } from '../stock/service.js';
import * as catalogue from './service.js';
import { categoryFromPos } from './pos-category.js';
import { createPrintedProduct } from './pos-products.js';

/** The shop-wide low-stock threshold, read once per request. */
const shopThreshold = async (ctx: GraphQLContext) =>
  (await ctx.loaders.settings.load('shop')).lowStockThreshold;

async function categoryOf(product: ProductRecord, ctx: GraphQLContext): Promise<CategoryRecord> {
  // Published products always have one (publishing needs an active category).
  if (!product.categoryId) throw new Error(`Product ${product._id.toString()} has no category`);
  const category = await ctx.loaders.categoryById.load(product.categoryId.toString());
  // Categories are never deleted, so this only fails if the data was changed by hand.
  if (!category)
    throw new Error(`Category ${product.categoryId.toString()} of a product is missing`);
  return category;
}

async function variantsOf(
  product: ProductRecord,
  ctx: GraphQLContext,
  options: { activeOnly: boolean },
) {
  const all = await ctx.loaders.variantsByProductId.load(product._id.toString());
  const list = options.activeOnly ? all.filter((v) => v.active) : all;
  return catalogue.orderVariants(product, list).map((variant) => ({ variant, product }));
}

const priceRange = (p: ProductRecord) =>
  p.minPrice === null || p.maxPrice === null ? null : { min: p.minPrice, max: p.maxPrice };

const variantBase = {
  id: ({ variant }: { variant: VariantRecord }) => variant._id.toString(),
  sku: ({ variant }: { variant: VariantRecord }) => variant.sku,
  size: ({ variant }: { variant: VariantRecord }) => variant.size,
  colourId: ({ variant }: { variant: VariantRecord }) => variant.colourId.toString(),
  price: ({ variant, product }: { variant: VariantRecord; product: ProductRecord }) =>
    variantPrice(variant, product),
  compareAtPrice: ({ variant, product }: { variant: VariantRecord; product: ProductRecord }) =>
    variantCompareAt(variant, product),
};

export const catalogueResolvers: Resolvers = {
  Query: {
    categories: () => catalogue.listCategories({ includeInactive: false }),
    products: (_parent, args) => catalogue.listPublicProducts(args),
    product: (_parent, { slug }) => catalogue.getPublicProduct(slug),
    catalogueCategories: () => catalogue.listCategories({ includeInactive: true }),
    catalogueProducts: (_parent, args) => catalogue.listCatalogueProducts(args),
    catalogueProduct: (_parent, { id }) => catalogue.getCatalogueProduct(id),
  },
  Mutation: {
    createCategory: (_p, { input }, ctx) => catalogue.createCategory(actorFrom(ctx), input),
    updateCategory: (_p, { id, input }, ctx) => catalogue.updateCategory(actorFrom(ctx), id, input),
    createProduct: (_p, { input }, ctx) => catalogue.createProduct(actorFrom(ctx), input),
    createPrintedProduct: (_p, { input }, ctx) => createPrintedProduct(actorFrom(ctx), input),
    updateProduct: (_p, { id, input }, ctx) => catalogue.updateProduct(actorFrom(ctx), id, input),
    setProductStatus: (_p, { id, status }, ctx) =>
      catalogue.setProductStatus(actorFrom(ctx), id, status),
    publishReadyProducts: (_p, _args, ctx) => catalogue.publishReadyProducts(actorFrom(ctx)),
    addProductColour: (_p, { productId, input }, ctx) =>
      catalogue.addProductColour(actorFrom(ctx), productId, input),
    updateProductColour: (_p, { productId, colourId, input }, ctx) =>
      catalogue.updateProductColour(actorFrom(ctx), productId, colourId, input),
    setColourPhotos: (_p, { productId, colourId, uploadIds }, ctx) =>
      catalogue.setColourPhotos(actorFrom(ctx), productId, colourId, uploadIds),
    addVariants: (_p, { productId, variants }, ctx) =>
      catalogue.addVariants(actorFrom(ctx), productId, variants),
    updateVariant: (_p, { id, input }, ctx) => catalogue.updateVariant(actorFrom(ctx), id, input),
    setVariantActive: (_p, { id, active }, ctx) =>
      catalogue.setVariantActive(actorFrom(ctx), id, active),
  },
  Category: {
    id: (c) => c._id.toString(),
    imageUrl: (c) => publicUrlOf(c.imageKey ?? null),
    imageThumbnailUrl: (c) => publicUrlOf(c.imageThumbnailKey ?? null),
    imageUploadId: (c) => c.imageUploadId?.toString() ?? null,
    fromPos: (c) => Boolean(c.posCategoryId),
  },
  ProductColour: {
    id: (c) => c._id.toString(),
  },
  ProductPhoto: {
    uploadId: (p) => p.uploadId.toString(),
    url: (p) => publicUrlOf(p.key)!,
    thumbnailUrl: (p) => publicUrlOf(p.thumbnailKey)!,
  },
  // Storefront types: built only from published products by the public queries; no cost field.
  Product: {
    id: (p) => p._id.toString(),
    category: (p, _args, ctx) => categoryOf(p, ctx),
    price: (p) => p.minPrice ?? p.price,
    priceRange: (p) => priceRange(p) ?? { min: p.price, max: p.price },
    compareAtPrice: (p) => shownCompareAt(p.compareAtPrice, p.minPrice ?? p.price),
    colours: (p) => {
      const onSale = new Set(p.colourIds.map((id) => id.toString()));
      return p.colours.filter((c) => onSale.has(c._id.toString()));
    },
    variants: (p, _args, ctx) => variantsOf(p, ctx, { activeOnly: true }),
    inStock: async (p, _args, ctx) =>
      !p.posOffSale &&
      (await variantsOf(p, ctx, { activeOnly: true })).some(
        ({ variant }) => availableOf(variant) > 0,
      ),
    onSale: (p) => !p.posOffSale,
  },
  ProductVariant: {
    ...variantBase,
    inStock: ({ variant, product }) => !product.posOffSale && availableOf(variant) > 0,
    fewLeft: async ({ variant, product }, _args, ctx) =>
      !product.posOffSale && isFewLeft(variant, await shopThreshold(ctx)),
  },
  CatalogueProduct: {
    id: (p) => p._id.toString(),
    previousSlugs: async (p, _args, ctx) =>
      (await ctx.loaders.slugsByProductId.load(p._id.toString())).filter((s) => s !== p.slug),
    category: (p, _args, ctx) => (p.categoryId ? categoryOf(p, ctx) : null),
    pos: (p) =>
      p.pos
        ? {
            code: p.pos.code,
            type: p.pos.type,
            name: p.pos.name,
            onSale: p.pos.active && p.pos.price >= 1,
            syncedAt: p.pos.syncedAt,
          }
        : null,
    printBase: (p) =>
      p.printBaseProductId ? catalogue.getCatalogueProduct(p.printBaseProductId.toString()) : null,
    printFee: (p) => p.printFee ?? null,
    posOffSale: (p) => p.posOffSale ?? false,
    categoryFromPos: (p) => categoryFromPos(p),
    priceRange: (p) => priceRange(p),
    variants: (p, _args, ctx) => variantsOf(p, ctx, { activeOnly: false }),
  },
  CatalogueVariant: {
    ...variantBase,
    product: ({ product }) => product,
    active: ({ variant }) => variant.active,
    cost: ({ variant, product }) => variantCost(variant, product),
    priceOverride: ({ variant }) => variant.price,
    compareAtPriceOverride: ({ variant }) => variant.compareAtPrice,
    costOverride: ({ variant }) => variant.cost,
    posSku: ({ variant }) => variant.posSku ?? null,
    onHand: ({ variant }) => variant.onHand,
    reserved: ({ variant }) => variant.reserved,
    available: ({ variant }) => availableOf(variant),
    lowStockThresholdOverride: ({ variant }) => variant.lowStockThreshold,
    lowStock: async ({ variant }, _args, ctx) => isLowStock(variant, await shopThreshold(ctx)),
    createdAt: ({ variant }) => variant.createdAt,
    updatedAt: ({ variant }) => variant.updatedAt,
  },
};
