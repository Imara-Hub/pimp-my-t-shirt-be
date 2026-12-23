import DataLoader from 'dataloader';
import { Types } from 'mongoose';
import {
  CategoryModel,
  VariantModel,
  type CategoryRecord,
  type VariantRecord,
} from '../modules/catalogue/model.js';
import { slugsOfProducts } from '../modules/catalogue/service.js';
import type { ShopSettingsRecord } from '../modules/settings/model.js';
import { getSettings } from '../modules/settings/service.js';
import { StaffModel, type StaffRecord } from '../modules/staff/model.js';

/** A loader that fetches documents by id in one query and answers null for missing ones. */
function byIdLoader<T extends { _id: Types.ObjectId }>(
  find: (ids: Types.ObjectId[]) => Promise<T[]>,
): DataLoader<string, T | null> {
  return new DataLoader<string, T | null>(async (ids) => {
    const rows = await find(ids.map((id) => new Types.ObjectId(id)));
    const byId = new Map(rows.map((r) => [r._id.toString(), r]));
    return ids.map((id) => byId.get(id) ?? null);
  });
}

/**
 * Batched loaders, created fresh for every request (rule 17), so a list of N items makes one query
 * per related collection instead of N.
 */
export function createLoaders() {
  return {
    staffById: byIdLoader((ids) => StaffModel.find({ _id: { $in: ids } }).lean<StaffRecord[]>()),
    categoryById: byIdLoader((ids) =>
      CategoryModel.find({ _id: { $in: ids } }).lean<CategoryRecord[]>(),
    ),
    /** Every variant (active or not) of each product. */
    variantsByProductId: new DataLoader<string, VariantRecord[]>(async (productIds) => {
      const rows = await VariantModel.find({
        productId: { $in: productIds.map((id) => new Types.ObjectId(id)) },
      }).lean<VariantRecord[]>();
      const byProduct = new Map<string, VariantRecord[]>();
      for (const row of rows) {
        const key = row.productId.toString();
        byProduct.set(key, [...(byProduct.get(key) ?? []), row]);
      }
      return productIds.map((id) => byProduct.get(id) ?? []);
    }),
    /** Every slug (current and old) of each product, newest first. */
    slugsByProductId: new DataLoader<string, string[]>((ids) => slugsOfProducts(ids)),
    /** The shop settings, read at most once per request (key: "shop"). */
    settings: new DataLoader<'shop', ShopSettingsRecord>(async (keys) => {
      const settings = await getSettings();
      return keys.map(() => settings);
    }),
  };
}

export type Loaders = ReturnType<typeof createLoaders>;
