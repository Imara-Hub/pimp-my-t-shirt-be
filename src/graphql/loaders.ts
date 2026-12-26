import DataLoader from 'dataloader';
import { Types } from 'mongoose';
import {
  CategoryModel,
  ProductModel,
  VariantModel,
  type CategoryRecord,
  type ProductRecord,
  type VariantRecord,
} from '../modules/catalogue/model.js';
import { publicProductsByIds, slugsOfProducts } from '../modules/catalogue/service.js';
import type { ShopSettingsRecord } from '../modules/settings/model.js';
import { getSettings } from '../modules/settings/service.js';
import { LiveProductModel, type LiveProductRecord } from '../modules/live/model.js';
import { OutboxModel, type OutboxRecord } from '../modules/notifications/model.js';
import { PaymentModel, type PaymentRecord } from '../modules/payments/model.js';
import { StaffModel, type StaffRecord } from '../modules/staff/model.js';
import { CustomOrderModel, type CustomOrderRecord } from '../modules/custom-orders/model.js';
import { OrderModel, type OrderRecord } from '../modules/orders/model.js';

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

/** Rows grouped under each key, in the keys' order (rows keep their order); [] for a key with none. */
function groupedBy<T>(keys: readonly string[], rows: T[], keyOf: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return keys.map((key) => groups.get(key) ?? []);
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
    productById: byIdLoader((ids) =>
      ProductModel.find({ _id: { $in: ids } }).lean<ProductRecord[]>(),
    ),
    /** Only products the storefront may show (published, in an active category). */
    publicProductById: byIdLoader(async (ids) => [...(await publicProductsByIds(ids)).values()]),
    orderById: byIdLoader((ids) => OrderModel.find({ _id: { $in: ids } }).lean<OrderRecord[]>()),
    customOrderById: byIdLoader((ids) =>
      CustomOrderModel.find({ _id: { $in: ids } }).lean<CustomOrderRecord[]>(),
    ),
    /** Every variant (active or not) of each product. */
    variantsByProductId: new DataLoader<string, VariantRecord[]>(async (productIds) => {
      const rows = await VariantModel.find({
        productId: { $in: productIds.map((id) => new Types.ObjectId(id)) },
      }).lean<VariantRecord[]>();
      return groupedBy(productIds, rows, (r) => r.productId.toString());
    }),
    /** Every payment attempt of each order, newest first. */
    paymentsByOrderId: new DataLoader<string, PaymentRecord[]>(async (orderIds) => {
      const rows = await PaymentModel.find({
        orderId: { $in: orderIds.map((id) => new Types.ObjectId(id)) },
      })
        .sort({ createdAt: -1, _id: -1 })
        .lean<PaymentRecord[]>();
      return groupedBy(orderIds, rows, (r) => r.orderId.toString());
    }),
    /** The active products of each live session, in their order. */
    liveProductsBySessionId: new DataLoader<string, LiveProductRecord[]>(async (sessionIds) => {
      const rows = await LiveProductModel.find({
        sessionId: { $in: sessionIds.map((id) => new Types.ObjectId(id)) },
        active: true,
      })
        .sort({ position: 1 })
        .lean<LiveProductRecord[]>();
      return groupedBy(sessionIds, rows, (r) => r.sessionId.toString());
    }),
    /** Every outbox message about each order, oldest first. */
    notificationsByOrderId: new DataLoader<string, OutboxRecord[]>(async (orderIds) => {
      const rows = await OutboxModel.find({ entityType: 'order', entityId: { $in: [...orderIds] } })
        .sort({ _id: 1 })
        .lean<OutboxRecord[]>();
      return groupedBy(orderIds, rows, (r) => r.entityId);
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

/** Resolver for a `by: Staff` field on an embedded record that stores the staff id (notes, refunds...). */
export const staffWho = (
  record: { by: Types.ObjectId },
  _args: unknown,
  ctx: { loaders: Loaders },
): Promise<StaffRecord | null> => ctx.loaders.staffById.load(record.by.toHexString());
