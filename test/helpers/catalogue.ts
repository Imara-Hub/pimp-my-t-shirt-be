import { Types } from 'mongoose';
import type { Actor } from '../../src/modules/audit/service.js';
import {
  VariantModel,
  type CategoryRecord,
  type ProductRecord,
  type VariantRecord,
} from '../../src/modules/catalogue/model.js';
import * as catalogue from '../../src/modules/catalogue/service.js';
import * as stock from '../../src/modules/stock/service.js';
import { UploadModel, UploadStatus } from '../../src/modules/uploads/model.js';

/** Test catalogue data built through the catalogue service (as staff would). */

export const text = (en: string, sw = `${en} (sw)`) => ({ sw, en });

export async function newCategory(actor: Actor, name = 'T-shirts'): Promise<CategoryRecord> {
  return catalogue.createCategory(actor, { name: text(name) });
}

/** A READY image upload (the upload flow itself is tested in the uploads module). */
export async function readyPhoto(
  purpose:
    | 'PRODUCT_PHOTO'
    | 'SHOP_LOGO'
    | 'CATEGORY_IMAGE'
    | 'BANNER_IMAGE'
    | 'PAGE_IMAGE' = 'PRODUCT_PHOTO',
): Promise<string> {
  const _id = new Types.ObjectId();
  await UploadModel.create({
    _id,
    purpose,
    status: UploadStatus.READY,
    fileName: 'tee.png',
    declaredType: 'image/png',
    declaredSize: 100,
    storageKey: `staging/${_id.toHexString()}`,
    contentType: 'image/png',
    size: 100,
    width: 1600,
    height: 1200,
    variants: [
      {
        name: 'large',
        key: `products/${_id.toHexString()}/large.webp`,
        width: 1600,
        height: 1200,
        size: 50,
      },
      {
        name: 'thumb',
        key: `products/${_id.toHexString()}/thumb.webp`,
        width: 400,
        height: 300,
        size: 10,
      },
    ],
  });
  return _id.toHexString();
}

export interface Built {
  product: ProductRecord;
  colourId: string;
}

/** A product with one colour, a photo and the given sizes; published unless told otherwise. */
export async function buildProduct(
  actor: Actor,
  options: {
    name?: string;
    price?: number;
    sizes?: ('S' | 'M' | 'L' | 'XL' | 'XXL' | 'XXXL')[];
    family?: string;
    categoryId?: string;
    publish?: boolean;
    description?: string;
  } = {},
): Promise<Built> {
  const categoryId =
    options.categoryId ?? (await newCategory(actor, `Cat ${Math.random()}`))._id.toString();
  let product = await catalogue.createProduct(actor, {
    name: text(options.name ?? 'Classic Tee'),
    categoryId,
    price: options.price ?? 25_000,
    cost: 9_000,
    ...(options.description ? { description: text(options.description) } : {}),
  });
  product = await catalogue.addProductColour(actor, product._id, {
    name: text('Black', 'Nyeusi'),
    family: options.family ?? 'BLACK',
    hex: '#111111',
  });
  const colourId = product.colours[0]!._id.toHexString();
  product = await catalogue.setColourPhotos(actor, product._id, colourId, [await readyPhoto()]);
  product = await catalogue.addVariants(
    actor,
    product._id,
    (options.sizes ?? ['M', 'L']).map((size) => ({ colourId, size })),
  );
  if (options.publish !== false) {
    product = await catalogue.setProductStatus(actor, product._id, 'PUBLISHED');
  }
  return { product, colourId };
}

/** A published product (default price 25 000) with M and L, each with `onHand` on the shelf. */
export async function stockedProduct(
  actor: Actor,
  options: { onHand?: number; price?: number } = {},
): Promise<{ product: ProductRecord; m: VariantRecord; l: VariantRecord }> {
  const onHand = options.onHand ?? 10;
  const { product } = await buildProduct(actor, {
    sizes: ['M', 'L'],
    price: options.price ?? 25_000,
  });
  const ids = await VariantModel.find({ productId: product._id }, { _id: 1 })
    .sort({ _id: 1 })
    .lean();
  if (onHand > 0) {
    for (const { _id } of ids) {
      await stock.receiveStock(actor, {
        variantId: _id.toHexString(),
        quantity: onHand,
        reason: 'NEW_STOCK',
      });
    }
  }
  const variants = await VariantModel.find({ productId: product._id }).sort({ _id: 1 }).lean();
  return { product, m: variants[0]!, l: variants[1]! };
}
