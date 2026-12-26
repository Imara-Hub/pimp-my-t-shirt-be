/**
 * Fills a database with a big, believable demo shop, built through the real services (the same
 * code the API runs), so stock, money, audit entries and order history all agree:
 *
 * - settings, logo, delivery zones, categories with pictures, ~50 products (plain and printed) in
 *   many colours and every size, with generated photos, stock and a few drafts and archived ones;
 *   with the POS connected (POS_API_URL), the POS's products and stock instead, with printed
 *   designs on its plain round neck (nothing is written to the POS);
 * - home banners, featured sections and every info page;
 * - discount codes, past TikTok live sessions (and one scheduled, one draft);
 * - ~1 500 orders over the last 120 days in every state (paid online, paid at delivery, cancelled,
 *   refunded, returned, expired, still in progress), placed through cart and checkout;
 * - custom DTF orders at every step.
 *
 * Orders are made now and then moved back to their day: every date on the order and the records
 * that belong to it (payments, stock hold and movements, SMS code, messages) is shifted together.
 * Messages are marked as sent: the demo never sends an SMS or email.
 *
 * Only for a local development database: see seed-demo.ts for the safety checks.
 */
import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import mongoose from 'mongoose';
import type { StaffActor } from '../../graphql/require-staff.js';
import { hashPassword } from '../../lib/password.js';
import { getPayments } from '../../providers/payment/index.js';
import type { MockPaymentProvider } from '../../providers/payment/mock.js';
import { ConsoleSms, getSms } from '../../providers/sms/index.js';
import { getStorage } from '../../providers/storage/index.js';
import { SYSTEM_ACTOR } from '../../modules/audit/service.js';
import * as cart from '../../modules/cart/service.js';
import { ProductModel, VariantModel, type ProductRecord } from '../../modules/catalogue/model.js';
import { createPrintedProduct } from '../../modules/catalogue/pos-products.js';
import { syncFromPos } from '../../modules/pos/service.js';
import { posConnected } from '../../lib/pos-link.js';
import * as catalogue from '../../modules/catalogue/service.js';
import * as content from '../../modules/content/service.js';
import { CustomOrderModel, type CustomOrderRecord } from '../../modules/custom-orders/model.js';
import * as custom from '../../modules/custom-orders/service.js';
import * as delivery from '../../modules/delivery/service.js';
import * as discounts from '../../modules/discounts/service.js';
import * as live from '../../modules/live/service.js';
import { OrderModel, type OrderRecord } from '../../modules/orders/model.js';
import * as processing from '../../modules/orders/processing.js';
import * as orders from '../../modules/orders/service.js';
import { PaymentModel, type PaymentRecord } from '../../modules/payments/model.js';
import * as payments from '../../modules/payments/service.js';
import * as settings from '../../modules/settings/service.js';
import { StaffModel } from '../../modules/staff/model.js';
import { insertStaffAudited } from '../../modules/staff/service.js';
import { ReservationModel } from '../../modules/stock/model.js';
import * as stock from '../../modules/stock/service.js';
import { UploadModel, type UploadRecord } from '../../modules/uploads/model.js';
import * as uploads from '../../modules/uploads/service.js';
import {
  CATEGORIES,
  COLOURS,
  COURIERS,
  FIRST_NAMES,
  INFO_PAGES,
  LAST_NAMES,
  PHONE_PREFIXES,
  PRODUCTS,
  ZONES,
  type CategoryKey,
  type DemoProduct,
  type Size,
} from './data.js';
import {
  bannerPhoto,
  categoryPhoto,
  logoPhoto,
  pagePhoto,
  shirtPhoto,
  type DesignKey,
  type ShirtOptions,
} from './images.js';

export interface DemoOptions {
  /** Web orders (live orders come on top). */
  orders: number;
  /** How far back the orders go. */
  days: number;
  customOrders: number;
  /** Same seed, same shop. */
  seed: number;
  /** Fewer products for sale (tests); every product by default. Drafts and archived always come. */
  productLimit?: number;
  /** Demo staff (MANAGER, ORDER_STAFF, PRINT_OPERATOR) get this password; none without it. */
  staffPassword: string | null;
  log: (message: string) => void;
}

export interface DemoSummary {
  products: number;
  variants: number;
  photos: number;
  orders: number;
  liveOrders: number;
  customOrders: number;
  customers: number;
  skipped: Record<string, number>;
}

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
/** Shop days start at 00:00 in Dar es Salaam (UTC+3). */
const EAT = 3 * HOUR;

// --- randomness (repeatable) ---------------------------------------------------------------------

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let rnd: () => number = Math.random;
const int = (min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
const chance = (p: number) => rnd() < p;
function weighted<T>(items: readonly T[], weight: (t: T) => number): T {
  const total = items.reduce((n, t) => n + weight(t), 0);
  let r = rnd() * total;
  for (const t of items) {
    r -= weight(t);
    if (r <= 0) return t;
  }
  return items[items.length - 1]!;
}
/** Why the API refused something: its error code, or the message. */
const errorCodeOf = (err: unknown): string =>
  (err as { code?: string }).code ?? (err instanceof Error ? err.message : 'ERROR');
const countSkip = (skipped: Record<string, number>, why: string) => {
  skipped[why] = (skipped[why] ?? 0) + 1;
};

const randomIp = () => `10.${int(0, 255)}.${int(0, 255)}.${int(1, 254)}`;

// --- helpers ---------------------------------------------------------------------------------------

const db = () => mongoose.connection.db!;
const text = (sw: string, en: string) => ({ sw, en });
const isoDay = (msAgo: number) => new Date(Date.now() - msAgo);

/** Rate limits protect the real API from abuse; the seed is one trusted caller doing a lot. */
const clearRateLimits = () => db().collection('rate_limits').deleteMany({});

/** Moves every date inside a document by `ms` (ids and other values untouched). */
function shifted(value: unknown, ms: number): unknown {
  if (value instanceof Date) return new Date(value.getTime() + ms);
  if (Array.isArray(value)) return value.map((v) => shifted(v, ms));
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shifted(v, ms)]));
  }
  return value;
}

async function shiftDocs(collection: string, filter: object, ms: number): Promise<void> {
  if (ms === 0) return;
  const c = db().collection(collection);
  for (const doc of await c.find(filter).toArray()) {
    await c.replaceOne({ _id: doc._id }, shifted(doc, ms) as typeof doc);
  }
}

/** Moves an order and everything that belongs to it so it was placed at `at`. */
async function moveOrderTo(order: OrderRecord, at: Date): Promise<void> {
  const fresh = (await OrderModel.findById(order._id).lean<OrderRecord>())!;
  const ms = at.getTime() - fresh.createdAt.getTime();
  await shiftDocs('orders', { _id: fresh._id }, ms);
  await shiftDocs('payments', { orderId: fresh._id }, ms);
  await shiftDocs('stock_reservations', { _id: fresh.reservationId }, ms);
  await shiftDocs('stock_movements', { reservationId: fresh.reservationId }, ms);
  if (fresh.phoneConfirmationId) {
    await shiftDocs('phone_confirmations', { _id: fresh.phoneConfirmationId }, ms);
  }
  await shiftDocs('notification_outbox', { entityId: fresh._id.toHexString() }, ms);
}

/** A time on day `daysAgo` (0 = today) between 08:00 and 22:00 shop time, never in the future. */
function timeOnDay(daysAgo: number): Date {
  const now = Date.now();
  const dayStart = Math.floor((now + EAT) / DAY) * DAY - EAT - daysAgo * DAY;
  const at = dayStart + int(8 * 60, 22 * 60) * 60_000 + int(0, 59) * 1000;
  return new Date(Math.min(at, now - int(5, 90) * 60_000));
}

// --- pictures --------------------------------------------------------------------------------------

let photoCount = 0;

/** Uploads a picture the way the dashboard does: upload link, file, check and resize. */
async function uploadImage(
  actor: StaffActor,
  purpose: 'PRODUCT_PHOTO' | 'SHOP_LOGO' | 'CATEGORY_IMAGE' | 'BANNER_IMAGE' | 'PAGE_IMAGE',
  body: Buffer,
  fileName: string,
): Promise<string> {
  if (photoCount % 150 === 0) await clearRateLimits();
  photoCount++;
  const target = await uploads.requestImageUpload(actor, {
    purpose,
    contentType: 'image/png',
    size: body.length,
    fileName,
  });
  await putStaged(target.uploadId, body);
  await uploads.completeImageUpload(actor, target.uploadId);
  return target.uploadId;
}

/** Puts the file where the upload link points (private bucket, the upload's own key). */
async function putStaged(uploadId: string, body: Buffer): Promise<void> {
  const upload = (await UploadModel.findById(uploadId).lean<UploadRecord>())!;
  await getStorage().put({
    bucket: 'private',
    key: upload.storageKey,
    body,
    contentType: 'image/png',
  });
}

// --- the shop --------------------------------------------------------------------------------------

interface SeededVariant {
  id: string;
  productId: string;
  colourId: string;
  size: Size;
  category: CategoryKey;
  printed: boolean;
  price: number;
  /** What the seed believes is left (it never sells more). */
  available: number;
}

interface SeededProduct {
  record: ProductRecord;
  def: DemoProduct;
  variants: SeededVariant[];
}

const SIZE_WEIGHT: Record<Size, number> = { S: 0.6, M: 1.3, L: 1.4, XL: 1, XXL: 0.6, XXXL: 0.35 };

async function seedSettings(actor: StaffActor, log: DemoOptions['log']): Promise<void> {
  log('settings and logo');
  const logoUploadId = await uploadImage(actor, 'SHOP_LOGO', await logoPhoto(), 'logo.png');
  await settings.updateSettings(actor, {
    name: text('Pimp My T-shirt', 'Pimp My T-shirt'),
    logoUploadId,
    contacts: {
      phone: '0712 000 111',
      whatsapp: '0712 000 111',
      email: 'hello@example.com',
      instagram: 'pimpmytshirt.demo',
      tiktok: 'pimpmytshirt.demo',
    },
    pickupAddress: text(
      'Mtaa wa Msimbazi, Kariakoo, Dar es Salaam (karibu na soko)',
      'Msimbazi Street, Kariakoo, Dar es Salaam (near the market)',
    ),
    payOnDeliveryEnabled: true,
    payOnDeliveryMaxAmount: 250_000,
    pickupEnabled: true,
    freeDeliveryMinAmount: 150_000,
    lowStockThreshold: 3,
  });
}

async function seedZones(
  actor: StaffActor,
): Promise<{ id: string; areas: string[]; pod: boolean }[]> {
  const zones: { id: string; areas: string[]; pod: boolean }[] = [];
  for (const [i, z] of ZONES.entries()) {
    const zone = await delivery.createZone(actor, {
      name: text(z.sw, z.en),
      description: text(z.areasSw, z.areasEn),
      fee: z.fee,
      estimatedDays: { min: z.min, max: z.max },
      payOnDelivery: z.payOnDelivery,
      active: z.active,
      sortOrder: i * 10,
    });
    if (z.active) zones.push({ id: zone._id.toHexString(), areas: z.areas, pod: z.payOnDelivery });
  }
  return zones;
}

function shirtOf(
  def: DemoProduct,
  colourKey: string,
  side: 'front' | 'back' = 'front',
): ShirtOptions {
  return {
    hex: COLOURS[colourKey]!.hex,
    side,
    design: side === 'front' ? (def.design ?? null) : def.design === 'DAR_255' ? 'DAR_255' : null,
    vNeck: def.vNeck,
  };
}

/** The products to make: all of them, or an even spread of `limit` (plain, printed, oversized...). */
function productDefs(limit?: number): DemoProduct[] {
  const forSale = PRODUCTS.filter((p) => !p.status);
  if (!limit || limit >= forSale.length) return PRODUCTS;
  const step = Math.ceil(forSale.length / limit);
  return [...forSale.filter((_, i) => i % step === 0), ...PRODUCTS.filter((p) => p.status)];
}

async function seedCategories(
  actor: StaffActor,
  log: DemoOptions['log'],
): Promise<Map<CategoryKey, string>> {
  log('categories');
  const categoryIds = new Map<CategoryKey, string>();
  for (const [i, c] of CATEGORIES.entries()) {
    const examples = PRODUCTS.filter((p) => p.category === c.key).slice(0, 3);
    const imageUploadId = await uploadImage(
      actor,
      'CATEGORY_IMAGE',
      await categoryPhoto(
        c.background,
        examples.map((p, n) => shirtOf(p, p.colours[n % p.colours.length]!)),
      ),
      `category-${c.key.toLowerCase()}.png`,
    );
    const category = await catalogue.createCategory(actor, {
      name: text(c.sw, c.en),
      description: text(c.descriptionSw, c.descriptionEn),
      sortOrder: i * 10,
      imageUploadId,
    });
    if (!c.active) await catalogue.updateCategory(actor, category._id, { active: false });
    categoryIds.set(c.key, category._id.toHexString());
  }
  return categoryIds;
}

/**
 * With the POS connected, categories are the POS's (made online by the sync): each demo category is the
 * POS category of the same name (e.g. Plain), which gets the demo's picture, description and order.
 * A demo category the POS does not have uses the POS's first one, so the demo's links still work.
 */
async function decoratePosCategories(
  actor: StaffActor,
  log: DemoOptions['log'],
): Promise<Map<CategoryKey, string>> {
  log('categories (from the POS)');
  const fromPos = (await catalogue.listCategories({ includeInactive: true })).filter(
    (c) => c.posCategoryId,
  );
  if (fromPos.length === 0) throw new Error('The POS has no categories: add some first');
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const categoryIds = new Map<CategoryKey, string>();
  for (const [i, c] of CATEGORIES.entries()) {
    const match = fromPos.find(
      (p) => same(p.name.en, c.key) || same(p.name.en, c.en) || same(p.name.en, c.sw),
    );
    if (!match) {
      categoryIds.set(c.key, fromPos[0]!._id.toHexString());
      continue;
    }
    const examples = PRODUCTS.filter((p) => p.category === c.key).slice(0, 3);
    const imageUploadId = await uploadImage(
      actor,
      'CATEGORY_IMAGE',
      await categoryPhoto(
        c.background,
        examples.map((p, n) => shirtOf(p, p.colours[n % p.colours.length]!)),
      ),
      `category-${c.key.toLowerCase()}.png`,
    );
    await catalogue.updateCategory(actor, match._id, {
      description: text(c.descriptionSw, c.descriptionEn),
      sortOrder: i * 10,
      imageUploadId,
    });
    categoryIds.set(c.key, match._id.toHexString());
  }
  return categoryIds;
}

async function seedCatalogue(
  actor: StaffActor,
  defs: DemoProduct[],
  log: DemoOptions['log'],
): Promise<{ products: SeededProduct[]; categoryIds: Map<CategoryKey, string> }> {
  const categoryIds = await seedCategories(actor, log);
  const products: SeededProduct[] = [];
  for (const [n, def] of defs.entries()) {
    log(`product ${n + 1}/${defs.length}: ${def.en}`);
    let product = await catalogue.createProduct(actor, {
      name: text(def.sw, def.en),
      description: text(def.descriptionSw, def.descriptionEn),
      categoryId: categoryIds.get(def.category)!,
      price: def.price,
      compareAtPrice: def.compareAtPrice ?? null,
      cost: def.cost,
    });
    for (const key of def.colours) {
      const c = COLOURS[key]!;
      product = await catalogue.addProductColour(actor, product._id, {
        name: text(c.sw, c.en),
        family: c.family,
        hex: c.hex,
      });
      const colourId = product.colours.at(-1)!._id.toHexString();
      const photos = [
        await uploadImage(
          actor,
          'PRODUCT_PHOTO',
          await shirtPhoto(shirtOf(def, key)),
          `${key}-front.png`,
        ),
      ];
      if (def.design) {
        photos.push(
          await uploadImage(
            actor,
            'PRODUCT_PHOTO',
            await shirtPhoto(shirtOf(def, key, 'back')),
            `${key}-back.png`,
          ),
        );
      }
      product = await catalogue.setColourPhotos(actor, product._id, colourId, photos);
      product = await catalogue.addVariants(
        actor,
        product._id,
        def.sizes.map((size) => ({ colourId, size })),
      );
    }
    if (def.status === 'ARCHIVED') {
      product = await catalogue.setProductStatus(actor, product._id, 'PUBLISHED');
    } else if (!def.status) {
      product = await catalogue.setProductStatus(actor, product._id, 'PUBLISHED');
    }

    // Stock: popular sizes get more; a few run low or out.
    const variants = await VariantModel.find({ productId: product._id }).lean();
    const seeded: SeededVariant[] = [];
    for (const v of variants) {
      const size = v.size;
      const roll = rnd();
      const quantity =
        roll < 0.05 ? 0 : roll < 0.12 ? int(1, 3) : Math.round(int(12, 45) * SIZE_WEIGHT[size]) + 4;
      if (quantity > 0 && def.status !== 'ARCHIVED') {
        await stock.receiveStock(actor, {
          variantId: v._id.toHexString(),
          quantity,
          reason: 'NEW_STOCK',
          note: 'Mzigo wa kwanza / first delivery',
        });
      }
      seeded.push({
        id: v._id.toHexString(),
        productId: product._id.toHexString(),
        colourId: v.colourId.toHexString(),
        size,
        category: def.category,
        printed: Boolean(def.design),
        price: def.price,
        available: def.status ? 0 : quantity,
      });
    }
    if (def.status === 'ARCHIVED') {
      product = await catalogue.setProductStatus(actor, product._id, 'ARCHIVED');
    }
    products.push({ record: product, def, variants: seeded });
  }
  // The first stock came in before the first order.
  await shiftDocs('stock_movements', { reservationId: null }, -130 * DAY);
  return { products, categoryIds };
}

/** Photos of every colour of a product, drawn for `def` (front, and back for designs). */
async function photographColours(actor: StaffActor, product: ProductRecord, def: DemoProduct) {
  for (const [i, colour] of product.colours.entries()) {
    const key = def.colours[i]!;
    const photos = [
      await uploadImage(
        actor,
        'PRODUCT_PHOTO',
        await shirtPhoto(shirtOf(def, key)),
        `${key}-front.png`,
      ),
    ];
    if (def.design) {
      photos.push(
        await uploadImage(
          actor,
          'PRODUCT_PHOTO',
          await shirtPhoto(shirtOf(def, key, 'back')),
          `${key}-back.png`,
        ),
      );
    }
    await catalogue.setColourPhotos(actor, product._id, colour._id, photos);
  }
}

/** The seed's view of a product's variants: what it may still sell (never more than there is). */
async function seededVariants(product: ProductRecord, def: DemoProduct): Promise<SeededVariant[]> {
  const variants = await VariantModel.find({ productId: product._id }).lean();
  return variants.map((v) => ({
    id: v._id.toHexString(),
    productId: product._id.toHexString(),
    colourId: v.colourId.toHexString(),
    size: v.size,
    category: def.category,
    printed: Boolean(def.design),
    price: product.price,
    available: Math.max(0, v.onHand - v.reserved),
  }));
}

/**
 * With the POS connected (POS_API_URL): the products, prices and stock are the POS's. The seed reads
 * them (the sync), gives each a category, description and drawn photos and publishes it, then adds
 * printed-on-demand designs on the first plain round neck. Nothing is written to the POS.
 */
async function seedCatalogueFromPos(
  actor: StaffActor,
  log: DemoOptions['log'],
): Promise<{ products: SeededProduct[]; categoryIds: Map<CategoryKey, string> }> {
  log('products from the POS');
  const read = await syncFromPos();
  if (!read) throw new Error('The POS could not be read (another sync was running): try again');
  if (read.failed) throw new Error(`${read.failed} POS product(s) could not be read: see the log`);
  const categoryIds = await decoratePosCategories(actor, log);
  const linked = await ProductModel.find({ 'pos.productId': { $type: 'string' } })
    .sort({ 'pos.code': 1 })
    .lean<ProductRecord[]>();
  if (linked.length === 0) throw new Error('The POS has no products with a price: add some first');

  const products: SeededProduct[] = [];
  for (const record of linked) {
    const category: CategoryKey = record.pos!.type === 'OVERSIZED' ? 'OVERSIZED' : 'PLAIN';
    const about = CATEGORIES.find((c) => c.key === category)!;
    // The POS colours, drawn with the colour group the sync guessed.
    const colours = record.colours.map((c) => {
      const key = `pos-${c.posColourKey!.toLowerCase()}`;
      COLOURS[key] = { key, sw: c.name.sw, en: c.name.en, family: c.family, hex: c.hex };
      return key;
    });
    const def: DemoProduct = {
      sw: record.name.sw,
      en: record.name.en,
      category,
      price: record.price,
      cost: record.cost ?? 0,
      colours,
      sizes: record.sizes,
      vNeck: record.pos!.type === 'V_NECK' || record.pos!.type === 'POLO',
      descriptionSw: about.descriptionSw,
      descriptionEn: about.descriptionEn,
      // Off sale in the POS: it stays a draft, and the demo sells none of it.
      ...(record.pos!.active ? {} : { status: 'DRAFT' as const }),
    };
    log(`product ${record.pos!.code}: ${record.name.en}`);
    // Its category is its POS category's (set by the sync).
    await catalogue.updateProduct(actor, record._id, {
      description: text(def.descriptionSw, def.descriptionEn),
    });
    await photographColours(actor, record, def);
    let product = await catalogue.getCatalogueProduct(record._id);
    if (record.pos!.active)
      product = await catalogue.setProductStatus(actor, record._id, 'PUBLISHED');
    products.push({ record: product, def, variants: await seededVariants(product, def) });
  }

  const base = products.find((p) => p.record.pos?.type === 'ROUND_NECK' && p.record.pos.active);
  if (base) {
    const designs = PRODUCTS.filter((p) => p.design && !p.status && p.category === 'PRINTED').slice(
      0,
      8,
    );
    for (const d of designs) {
      log(`printed design: ${d.en}`);
      const made = await createPrintedProduct(actor, {
        baseProductId: base.record._id.toHexString(),
        name: text(d.sw, d.en),
        description: text(d.descriptionSw, d.descriptionEn),
        categoryId: categoryIds.get('PRINTED')!,
        printFee: Math.max(5_000, d.price - base.record.price),
      });
      const def: DemoProduct = {
        ...d,
        colours: base.def.colours,
        sizes: made.sizes,
        price: made.price,
      };
      await photographColours(actor, made, def);
      const product = await catalogue.setProductStatus(actor, made._id, 'PUBLISHED');
      products.push({ record: product, def, variants: await seededVariants(product, def) });
    }
  }
  return { products, categoryIds };
}

async function seedContent(
  actor: StaffActor,
  products: SeededProduct[],
  log: DemoOptions['log'],
): Promise<void> {
  log('home banners, featured sections and info pages');
  const banners = [
    {
      title: text('Mpya wiki hii', 'New this week'),
      body: text('Fulana mpya za kuchapishwa zimefika.', 'New printed tees just arrived.'),
      button: text('Angalia', 'Shop now'),
      link: '/c/printed-t-shirts',
      background: '#111111',
      shirts: [
        { hex: '#f9c80e', design: 'SIMBA' as DesignKey },
        { hex: '#ffffff', design: 'HAKUNA_MATATA' as DesignKey },
        { hex: '#c62828', design: 'BONGO' as DesignKey },
      ],
      active: true,
      startsAt: null as Date | null,
      endsAt: null as Date | null,
    },
    {
      title: text('Fulana za kawaida kuanzia 12,000', 'Plain tees from 12,000'),
      body: text('Rangi 18, saizi S hadi 3XL.', '18 colours, sizes S to 3XL.'),
      button: text('Chagua rangi', 'Pick a colour'),
      link: '/c/plain-t-shirts',
      background: '#eef2f6',
      shirts: [{ hex: '#1a2a5a' }, { hex: '#2e7d32' }, { hex: '#ef6c00' }],
      active: true,
      startsAt: null,
      endsAt: null,
    },
    {
      title: text('Chapisha muundo wako', 'Print your own design'),
      body: text('Tuma muundo, tunakupa bei leo.', 'Send a design, get a price today.'),
      button: text('Anza sasa', 'Start now'),
      link: '/custom',
      background: '#ffc53d',
      shirts: [
        { hex: '#111111', design: 'KITENGE' as DesignKey },
        { hex: '#ffffff', design: 'SWAHILI_COAST' as DesignKey },
      ],
      active: true,
      startsAt: null,
      endsAt: null,
    },
    {
      title: text('Ofa ya sikukuu', 'Holiday offer'),
      body: text('Inakuja hivi karibuni.', 'Coming soon.'),
      button: null,
      link: null,
      background: '#6d1b2b',
      shirts: [{ hex: '#c62828', design: 'SIMBA' as DesignKey }, { hex: '#ffffff' }],
      active: true,
      startsAt: isoDay(-10 * DAY),
      endsAt: isoDay(-30 * DAY),
    },
    {
      title: text('Live ya TikTok kila Ijumaa', 'TikTok live every Friday'),
      body: text('Bei maalum wakati wa live tu.', 'Special prices during the live only.'),
      button: text('Fungua live', 'Open the live'),
      link: '/live',
      background: '#00838f',
      shirts: [{ hex: '#111111', design: 'DAR_255' as DesignKey }],
      active: false,
      startsAt: null,
      endsAt: null,
    },
  ];
  for (const [i, b] of banners.entries()) {
    const imageUploadId = await uploadImage(
      actor,
      'BANNER_IMAGE',
      await bannerPhoto({
        background: b.background,
        shirts: b.shirts,
      }),
      `banner-${i + 1}.png`,
    );
    const mobileImageUploadId =
      i < 3
        ? await uploadImage(
            actor,
            'BANNER_IMAGE',
            await bannerPhoto({
              background: b.background,
              shirts: b.shirts,
              phone: true,
            }),
            `banner-${i + 1}-phone.png`,
          )
        : null;
    await content.createBanner(actor, {
      title: b.title,
      text: b.body,
      buttonLabel: b.button,
      link: b.link,
      imageUploadId,
      mobileImageUploadId,
      sortOrder: i * 10,
      active: b.active,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
    });
  }

  const forSale = products.filter((p) => !p.def.status);
  const idsOf = (list: SeededProduct[]) => list.map((p) => p.record._id.toHexString());
  const sections = [
    { title: text('Mpya', 'New arrivals'), list: forSale.filter((p) => p.def.design).slice(-8) },
    {
      title: text('Zinazouzwa zaidi', 'Best sellers'),
      list: forSale.filter((p) => ['PRINTED', 'PLAIN'].includes(p.def.category)).slice(0, 8),
    },
    { title: text('Ofa', 'On sale'), list: forSale.filter((p) => p.def.compareAtPrice) },
  ];
  for (const [i, s] of sections.entries()) {
    // One draft in "New arrivals": staff see it marked "not shown", the shop leaves it out.
    const extra = i === 0 ? products.filter((p) => p.def.status === 'DRAFT').slice(0, 1) : [];
    await content.createHomeSection(actor, {
      title: s.title,
      productIds: idsOf([...s.list, ...extra]),
      sortOrder: i * 10,
      active: true,
    });
  }

  for (const page of INFO_PAGES) {
    const imageUploadId = page.image
      ? await uploadImage(
          actor,
          'PAGE_IMAGE',
          await pagePhoto(page.image.title, page.image.background, page.image.colours),
          `page-${page.key.toLowerCase()}.png`,
        )
      : null;
    await content.saveInfoPage(actor, page.key, {
      title: text(...page.title),
      intro: text(...page.intro),
      sections: page.sections.map((s) => ({
        heading: s.heading ? text(...s.heading) : null,
        body: text(...s.body),
      })),
      imageUploadId,
      // Terms stay a draft so the dashboard shows both states.
      published: page.key !== 'TERMS',
    });
  }
}

async function seedDiscounts(actor: StaffActor): Promise<string[]> {
  const codes = [
    {
      code: 'KARIBU10',
      type: 'PERCENT',
      value: 10,
      description: 'Karibu: 10% kwa oda ya kwanza',
      maxUsesPerPhone: 1,
    },
    {
      code: 'BONGO3000',
      type: 'FIXED',
      value: 3_000,
      description: 'Punguzo la 3,000',
      minOrderAmount: 40_000,
      maxUses: 400,
    },
    {
      code: 'WIKIENDI15',
      type: 'PERCENT',
      value: 15,
      description: 'Wikiendi: 15%',
      minOrderAmount: 60_000,
    },
    {
      code: 'SIKUKUU20',
      type: 'PERCENT',
      value: 20,
      description: 'Sikukuu iliyopita',
      endsAt: isoDay(40 * DAY),
      startsAt: isoDay(70 * DAY),
    },
    { code: 'ZAMANI5000', type: 'FIXED', value: 5_000, description: 'Imezimwa', active: false },
  ];
  for (const c of codes) await discounts.createDiscount(actor, c);
  return ['KARIBU10', 'BONGO3000', 'WIKIENDI15'];
}

async function seedStaff(owner: StaffActor, password: string | null, log: DemoOptions['log']) {
  const actors = { manager: owner, orderStaff: owner, printer: owner };
  if (!password) {
    log('no SEED_DEMO_STAFF_PASSWORD: demo staff skipped, the owner does everything');
    return actors;
  }
  const passwordHash = await hashPassword(password);
  const make = async (
    email: string,
    name: string,
    role: 'MANAGER' | 'ORDER_STAFF' | 'PRINT_OPERATOR',
  ) => {
    const existing = await StaffModel.findOne({ email }).lean();
    const staff =
      existing ??
      (await insertStaffAudited(SYSTEM_ACTOR, {
        email,
        name,
        role,
        passwordHash,
        mustChangePassword: false,
      }));
    return {
      type: 'STAFF',
      staffId: staff._id.toHexString(),
      role,
      requestId: 'seed-demo',
    } as StaffActor;
  };
  actors.manager = await make('manager@example.com', 'Neema Manager', 'MANAGER');
  actors.orderStaff = await make('orders@example.com', 'Juma Oda', 'ORDER_STAFF');
  actors.printer = await make('print@example.com', 'Daudi Printer', 'PRINT_OPERATOR');
  log('demo staff: manager@example.com, orders@example.com, print@example.com');
  return actors;
}

// --- buyers ---------------------------------------------------------------------------------------

interface Buyer {
  name: string;
  phone: string;
  email: string | null;
}

function makeBuyers(count: number): Buyer[] {
  const seen = new Set<string>();
  const buyers: Buyer[] = [];
  while (buyers.length < count) {
    const phone = `+255${pick(PHONE_PREFIXES)}${String(int(0, 9_999_999)).padStart(7, '0')}`;
    if (seen.has(phone)) continue;
    seen.add(phone);
    const first = pick(FIRST_NAMES);
    const last = pick(LAST_NAMES);
    buyers.push({
      name: `${first} ${last}`,
      phone,
      email: chance(0.3) ? `${first}.${last}${buyers.length}@example.com`.toLowerCase() : null,
    });
  }
  return buyers;
}

/** Regulars order often: the first fifth of the buyers place about half the orders. */
const pickBuyer = (buyers: Buyer[]) =>
  chance(0.5) ? buyers[int(0, Math.floor(buyers.length / 5))]! : pick(buyers);

// --- orders ---------------------------------------------------------------------------------------

type Fate =
  | 'PENDING'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'CONFIRMED'
  | 'PACKED'
  | 'SHIPPED'
  | 'READY'
  | 'FAILED'
  | 'DONE'
  | 'FAILED_THEN_DONE'
  | 'RETURNED';

function fateFor(daysAgo: number, isDelivery: boolean): Fate {
  const r = rnd();
  const out = (f: Fate): Fate => {
    if (!isDelivery && (f === 'SHIPPED' || f === 'FAILED')) return 'READY';
    if (!isDelivery && (f === 'FAILED_THEN_DONE' || f === 'RETURNED')) return 'DONE';
    if (isDelivery && f === 'READY') return 'SHIPPED';
    return f;
  };
  if (daysAgo === 0) {
    return out(
      r < 0.25
        ? 'PENDING'
        : r < 0.55
          ? 'CONFIRMED'
          : r < 0.72
            ? 'PACKED'
            : r < 0.85
              ? 'SHIPPED'
              : 'DONE',
    );
  }
  if (daysAgo <= 3) {
    return out(
      r < 0.05
        ? 'EXPIRED'
        : r < 0.1
          ? 'CANCELLED'
          : r < 0.3
            ? 'CONFIRMED'
            : r < 0.45
              ? 'PACKED'
              : r < 0.62
                ? 'SHIPPED'
                : r < 0.67
                  ? 'FAILED'
                  : 'DONE',
    );
  }
  return out(
    r < 0.06
      ? 'EXPIRED'
      : r < 0.12
        ? 'CANCELLED'
        : r < 0.15
          ? 'RETURNED'
          : r < 0.19
            ? 'FAILED_THEN_DONE'
            : 'DONE',
  );
}

interface Staff {
  owner: StaffActor;
  manager: StaffActor;
  orderStaff: StaffActor;
  printer: StaffActor;
}

const gateway = () => getPayments() as MockPaymentProvider;
const latestPayment = (orderId: Types.ObjectId) =>
  PaymentModel.findOne({ orderId }).sort({ createdAt: -1, _id: -1 }).lean<PaymentRecord>();
const reload = async (id: Types.ObjectId) => (await OrderModel.findById(id).lean<OrderRecord>())!;

/** The buyer answers the mobile-money prompt; the server checks it with the gateway. */
async function answerPrompt(orderId: Types.ObjectId, outcome: 'SUCCEEDED' | 'FAILED') {
  const attempt = await latestPayment(orderId);
  if (!attempt?.providerReference) return;
  await gateway().simulate(attempt.providerReference, outcome);
  await payments.settleFromGateway(attempt.providerReference);
}

/** The SMS code the buyer received (the console SMS keeps them in memory). */
function lastCode(phone: string): string | null {
  const sms = getSms();
  if (!(sms instanceof ConsoleSms)) return null;
  const match = sms.inbox(phone)[0]?.text.match(/\b(\d{6})\b/);
  return match?.[1] ?? null;
}

async function expireNow(order: OrderRecord): Promise<void> {
  await ReservationModel.updateOne(
    { _id: order.reservationId },
    { $set: { expiresAt: new Date(Date.now() - 1000) } },
  );
  await stock.releaseExpiredHolds();
}

/** Staff take the order from CONFIRMED to where its fate says. */
async function processOrder(order: OrderRecord, fate: Fate, staff: Staff): Promise<void> {
  const id = order._id;
  const move = (status: string, extra: object = {}) =>
    processing.updateOrderStatus(staff.orderStaff, id, { status, ...extra });
  const collect = async () => {
    const o = await reload(id);
    const due = o.total - o.amountPaid;
    if (due <= 0) return;
    const momo = chance(0.55);
    await payments.recordOrderPayment(staff.orderStaff, id, {
      amount: due,
      method: momo ? 'MOBILE_MONEY' : 'CASH',
      reference: momo ? `MP${int(100_000_000, 999_999_999)}` : null,
    });
  };
  const ship = () =>
    move('SHIPPED', {
      courier: {
        name: pick(COURIERS),
        trackingReference: chance(0.6) ? `TRK${int(10_000, 99_999)}` : null,
      },
    });
  const refundIfDue = async (share: number) => {
    const o = await reload(id);
    if (o.paymentStatus !== 'REFUND_DUE' || !chance(share)) return;
    await payments.recordOrderRefund(staff.owner, id, {
      amount: o.amountPaid - o.amountRefunded,
      method: 'MOBILE_MONEY',
      reference: `RF${int(100_000, 999_999)}`,
      note: 'Imerudishwa kwa M-Pesa / refunded by mobile money',
    });
  };
  const delivered = order.delivery.method === 'DELIVERY';

  if (chance(0.25)) {
    await processing.addOrderNote(
      staff.orderStaff,
      id,
      pick([
        'Mteja ameomba apigiwe simu kabla ya kufika.',
        'Customer asked for a call before delivery.',
        'Fungasha kama zawadi / gift wrap.',
        'Mteja yuko kazini hadi saa 11 jioni.',
      ]),
    );
  }
  switch (fate) {
    case 'CONFIRMED':
      return;
    case 'CANCELLED':
      await processing.cancelOrder(
        staff.manager,
        id,
        pick([
          'Mteja amebadilisha mawazo',
          'Customer ordered the wrong size',
          'Mteja hapatikani kwa simu',
        ]),
      );
      return refundIfDue(0.7);
    case 'PACKED':
      await move('PACKED');
      return;
    case 'SHIPPED':
      await move('PACKED');
      await ship();
      return;
    case 'READY':
      await move('PACKED');
      await move('READY_FOR_PICKUP');
      return;
    case 'FAILED':
      await move('PACKED');
      await ship();
      await move('DELIVERY_FAILED');
      return;
    case 'DONE':
      await move('PACKED');
      if (delivered) {
        await ship();
        await collect();
        await move('DELIVERED');
      } else {
        await move('READY_FOR_PICKUP');
        await collect();
        await move('PICKED_UP');
      }
      return;
    case 'FAILED_THEN_DONE':
      await move('PACKED');
      await ship();
      await move('DELIVERY_FAILED');
      await ship();
      await collect();
      await move('DELIVERED');
      return;
    case 'RETURNED':
      await move('PACKED');
      await ship();
      await move('DELIVERY_FAILED');
      await move('RETURNED');
      await refundIfDue(0.5);
      if (chance(0.6)) await processing.restockReturnedOrder(staff.manager, id, {});
      return;
    default:
      return;
  }
}

interface OrderJob {
  daysAgo: number;
  buyer: Buyer;
  lines: { variant: SeededVariant; quantity: number }[];
  zone: { id: string; areas: string[]; pod: boolean } | null;
  payOnDelivery: boolean;
  discountCode: string | null;
  liveCode: string | null;
  at?: Date;
}

/** Cart, checkout, then the buyer's and the staff's part. Returns the order, or null if skipped. */
async function runOrder(job: OrderJob, staff: Staff, skipped: Record<string, number>) {
  const meta = { ip: randomIp() };
  const skip = (why: string) => {
    countSkip(skipped, why);
    return null;
  };
  try {
    const { token } = await cart.createCart(meta);
    // A live buyer opens the live link first, so the cart shows live prices from the start.
    if (job.liveCode) await cart.setCartLiveSession(token, job.liveCode, meta);
    for (const l of job.lines) {
      await cart.addCartItem(token, { variantId: l.variant.id, quantity: l.quantity }, meta);
    }
    if (job.discountCode) {
      try {
        await cart.setCartDiscount(token, job.discountCode, meta);
      } catch {
        // Not usable on this cart (minimum, one per phone...): the buyer goes on without it.
      }
    }
    await cart.setCartDelivery(
      token,
      job.zone ? { method: 'DELIVERY', zoneId: job.zone.id } : { method: 'PICKUP' },
      meta,
    );
    const quote = await cart.quoteCart(token);
    if (!quote.readyForCheckout) return skip(quote.issues[0]?.code ?? 'NOT_READY');
    const method =
      job.payOnDelivery && quote.paymentMethods.includes('PAY_ON_DELIVERY')
        ? 'PAY_ON_DELIVERY'
        : 'ONLINE';
    const placed = await orders.placeOrder(
      {
        cartToken: token,
        clientRequestId: randomUUID(),
        paymentMethod: method,
        customer: { name: job.buyer.name, phone: job.buyer.phone, email: job.buyer.email },
        address: job.zone
          ? {
              area: pick(job.zone.areas),
              street: chance(0.6) ? `Mtaa wa ${pick(LAST_NAMES)}, nyumba na. ${int(1, 200)}` : null,
              landmark: chance(0.4)
                ? pick([
                    'Karibu na msikiti',
                    'Mbele ya shule',
                    'Jirani na duka la dawa',
                    'Near the bus stop',
                  ])
                : null,
            }
          : null,
        expectedTotal: quote.total,
        language: chance(0.75) ? 'sw' : 'en',
      },
      meta,
    );
    for (const l of job.lines) l.variant.available -= l.quantity;
    return placed.order;
  } catch (err) {
    return skip(errorCodeOf(err));
  }
}

async function finishOrder(order: OrderRecord, job: OrderJob, fate: Fate, staff: Staff) {
  const meta = { ip: randomIp() };
  const online = order.paymentMethod === 'ONLINE';
  if (fate === 'PENDING') return;
  if (fate === 'EXPIRED') {
    if (online && chance(0.5)) await answerPrompt(order._id, 'FAILED');
    await expireNow(order);
    return;
  }
  if (online) {
    if (chance(0.1)) {
      await answerPrompt(order._id, 'FAILED');
      await payments.retryOrderPayment(
        { publicCode: order.publicCode, phone: job.buyer.phone },
        meta,
      );
    }
    await answerPrompt(order._id, 'SUCCEEDED');
  } else {
    const code = lastCode(job.buyer.phone);
    if (!code) return;
    await orders.confirmOrderPhone(order.publicCode, code, meta);
  }
  const now = await reload(order._id);
  if (now.status !== 'CONFIRMED') return;
  await processOrder(now, fate, staff);
}

function sellable(variants: SeededVariant[], filter: (v: SeededVariant) => boolean) {
  return variants.filter((v) => v.available > 0 && filter(v));
}

function linesFor(pool: SeededVariant[]): OrderJob['lines'] {
  const count = weighted([1, 2, 3, 4], (n) => [60, 25, 10, 5][n - 1]!);
  const lines: OrderJob['lines'] = [];
  for (let i = 0; i < count; i++) {
    const options = pool.filter((v) => !lines.some((l) => l.variant.id === v.id));
    if (options.length === 0) break;
    const variant = weighted(options, (v) => SIZE_WEIGHT[v.size] * (v.printed ? 1.6 : 1));
    const quantity = Math.min(
      variant.available,
      weighted([1, 2, 3, 5], (q) => ({ 1: 70, 2: 20, 3: 7, 5: 3 })[q]!),
    );
    lines.push({ variant, quantity });
  }
  return lines;
}

/** How busy each day was: growing over time, busier at weekends. */
function dayWeights(days: number): number[] {
  return Array.from({ length: days }, (_, d) => {
    const date = new Date(Date.now() + EAT - d * DAY);
    const weekend = [5, 6, 0].includes(date.getUTCDay()) ? 1.4 : 1;
    return (0.5 + 1.2 * (1 - d / days)) * weekend;
  });
}

// --- live sessions --------------------------------------------------------------------------------

async function seedLive(
  products: SeededProduct[],
  allVariants: SeededVariant[],
  buyers: Buyer[],
  zones: { id: string; areas: string[]; pod: boolean }[],
  opts: DemoOptions,
  staff: Staff,
  skipped: Record<string, number>,
): Promise<number> {
  const printed = products.filter((p) => !p.def.status && p.def.design);
  // About one a fortnight (at most 6), spread over the period: 120 days gives 103, 86 ... 17.
  const sessionCount = Math.min(6, Math.max(1, Math.floor(opts.days / 14)));
  const sessionDays = Array.from({ length: sessionCount }, (_, k) =>
    Math.max(1, Math.round((opts.days * (sessionCount - k)) / (sessionCount + 1))),
  );
  let count = 0;
  for (const [n, daysAgo] of sessionDays.entries()) {
    const chosen = [printed[(n * 2) % printed.length]!, printed[(n * 2 + 1) % printed.length]!];
    const session = await live.createLiveSession(staff.manager, {
      title: text(`Live ya Ijumaa #${n + 1}`, `Friday live #${n + 1}`),
      payOnDeliveryEnabled: n % 3 !== 2,
      discountsAllowed: n === sessionDays.length - 1,
      products: chosen.map((p, i) => ({
        productId: p.record._id.toHexString(),
        livePrice: Math.round((p.def.price * 0.8) / 500) * 500,
        quantityLimit: i === 0 ? 60 : null,
        maxPerBuyer: 3,
      })),
    });
    await live.setLiveSessionStatus(staff.manager, session._id, 'LIVE');
    // Visits to the live link (people who looked, many did not buy).
    const visits = int(150, 400);
    await clearRateLimits();
    for (let v = 0; v < visits; v += 20) {
      await Promise.all(
        Array.from({ length: Math.min(20, visits - v) }, () =>
          live.openLiveLink(session.code, { ip: randomIp() }),
        ),
      );
    }
    const start = timeOnDay(daysAgo);
    // 19:30 shop time on that day.
    start.setTime(start.getTime() - ((start.getTime() + EAT) % DAY) + 19 * HOUR + 30 * 60_000);
    const ids = new Set(chosen.map((p) => p.record._id.toHexString()));
    const pool = () => sellable(allVariants, (v) => ids.has(v.productId));
    const orderCount = int(25, 55);
    for (let i = 0; i < orderCount; i++) {
      if (i % 40 === 0) await clearRateLimits();
      const options = pool();
      if (options.length === 0) break;
      const variant = weighted(options, (v) => SIZE_WEIGHT[v.size]);
      const zone = chance(0.7) ? pick(zones) : null;
      const job: OrderJob = {
        daysAgo,
        buyer: pickBuyer(buyers),
        lines: [
          {
            variant,
            quantity: Math.min(
              variant.available,
              weighted([1, 2], (q) => (q === 1 ? 80 : 20)),
            ),
          },
        ],
        zone,
        payOnDelivery: chance(0.5),
        discountCode: null,
        liveCode: session.code,
      };
      const order = await runOrder(job, staff, skipped);
      if (!order) continue;
      count++;
      const fate = fateFor(daysAgo, Boolean(zone));
      await finishOrder(order, job, fate === 'PENDING' ? 'CONFIRMED' : fate, staff);
      await moveOrderTo(order, new Date(start.getTime() + int(0, 100) * 60_000));
    }
    await live.setLiveSessionStatus(staff.manager, session._id, 'ENDED');
    const ms =
      start.getTime() - (await live.getLiveSession(session._id))!.createdAt.getTime() - HOUR;
    await shiftDocs('live_sessions', { _id: session._id }, ms);
    await db()
      .collection('live_sessions')
      .updateOne(
        { _id: session._id },
        {
          $set: {
            startedAt: start,
            endedAt: new Date(start.getTime() + 2 * HOUR),
            startsAt: start,
            endsAt: new Date(start.getTime() + 2 * HOUR),
          },
        },
      );
    opts.log(`live session ${n + 1}/${sessionDays.length}: ${count} live orders so far`);
  }
  // One coming up next Friday, one still being prepared.
  const next = printed.slice(0, 2);
  const inAWeek = new Date(Date.now() + 6 * DAY);
  const scheduled = await live.createLiveSession(staff.manager, {
    title: text('Live ya Ijumaa ijayo', 'Next Friday live'),
    startsAt: inAWeek,
    endsAt: new Date(inAWeek.getTime() + 2 * HOUR),
    payOnDeliveryEnabled: true,
    products: next.map((p) => ({
      productId: p.record._id.toHexString(),
      livePrice: Math.round((p.def.price * 0.75) / 500) * 500,
      quantityLimit: 50,
      maxPerBuyer: 2,
    })),
  });
  await live.setLiveSessionStatus(staff.manager, scheduled._id, 'SCHEDULED');
  await live.createLiveSession(staff.manager, {
    title: text('Live ya Sikukuu (rasimu)', 'Holiday live (draft)'),
    products: [{ productId: printed.at(-1)!.record._id.toHexString(), livePrice: 20_000 }],
  });
  return count;
}

// --- custom orders --------------------------------------------------------------------------------

type CustomStage =
  | 'SUBMITTED'
  | 'QUOTED'
  | 'CHANGES_REQUESTED'
  | 'APPROVED'
  | 'DEPOSIT_PAID'
  | 'IN_PRINTING'
  | 'PRINTED'
  | 'PACKED'
  | 'DONE'
  | 'REJECTED'
  | 'CANCELLED';

const CUSTOM_STAGES: [CustomStage, number][] = [
  ['SUBMITTED', 6],
  ['QUOTED', 6],
  ['CHANGES_REQUESTED', 3],
  ['APPROVED', 3],
  ['DEPOSIT_PAID', 4],
  ['IN_PRINTING', 4],
  ['PRINTED', 3],
  ['PACKED', 2],
  ['DONE', 12],
  ['REJECTED', 2],
  ['CANCELLED', 2],
];

async function privateUpload(
  kind: 'design' | 'preview',
  body: Buffer,
  fileName: string,
  staff: Staff,
): Promise<{ id: string; key?: string }> {
  const meta = { ip: randomIp() };
  if (kind === 'design') {
    const target = await uploads.requestDesignUpload(
      { contentType: 'image/png', size: body.length, fileName },
      meta,
    );
    await putStaged(target.uploadId, body);
    await uploads.completeDesignUpload(
      { uploadId: target.uploadId, uploadKey: target.uploadKey },
      meta,
    );
    return { id: target.uploadId, key: target.uploadKey };
  }
  const target = await uploads.requestPreviewUpload(staff.manager, {
    contentType: 'image/png',
    size: body.length,
    fileName,
  });
  await putStaged(target.uploadId, body);
  await uploads.completePreviewUpload(target.uploadId);
  return { id: target.uploadId };
}

async function seedCustomOrders(
  products: SeededProduct[],
  buyers: Buyer[],
  zones: { id: string; areas: string[]; pod: boolean }[],
  opts: DemoOptions,
  staff: Staff,
  skipped: Record<string, number>,
): Promise<number> {
  const blanks = products.filter((p) => !p.def.status && !p.def.design);
  const designs: DesignKey[] = [
    'KILIMANJARO',
    'SIMBA',
    'KITENGE',
    'ZANZIBAR',
    'MAMA_AFRIKA',
    'BONGO',
  ];
  const total = CUSTOM_STAGES.reduce((n, [, w]) => n + w, 0);
  let made = 0;
  for (let i = 0; i < opts.customOrders; i++) {
    if (i % 10 === 0) await clearRateLimits();
    const stage = weighted(CUSTOM_STAGES, ([, w]) => w / total)[0];
    const blank = pick(blanks);
    const colourIndex = int(0, blank.def.colours.length - 1);
    const colourKey = blank.def.colours[colourIndex]!;
    const colourId = blank.record.colours[colourIndex]!._id.toHexString();
    const design = pick(designs);
    const buyer = pickBuyer(buyers);
    const zone = chance(0.6) ? pick(zones) : null;
    const meta = { ip: randomIp() };
    const sizes = blank.def.sizes.filter(() => chance(0.4)).slice(0, 3);
    if (sizes.length === 0) sizes.push('L');
    try {
      const designUpload = await privateUpload(
        'design',
        await shirtPhoto({ hex: '#ffffff', design, background: '#ffffff' }),
        `muundo-${design.toLowerCase()}.png`,
        staff,
      );
      let c: CustomOrderRecord = await custom.submitCustomOrder(
        {
          productId: blank.record._id.toHexString(),
          colourId,
          sizes: sizes.map((size) => ({ size, quantity: int(1, 6) })),
          prints: chance(0.4)
            ? [
                { position: 'FRONT', size: 'A4' },
                { position: 'BACK', size: 'A3' },
              ]
            : [
                {
                  position: pick(['FRONT', 'LEFT_CHEST', 'BACK'] as const),
                  size: pick(['A5', 'A4', 'A3'] as const),
                },
              ],
          designUploadId: designUpload.id,
          uploadKey: designUpload.key,
          notes: pick([
            'Naomba rangi za muundo zibaki kama zilivyo.',
            'Ni kwa ajili ya timu yetu ya mpira.',
            'For our company team day.',
            'Harusi ya rafiki yangu, tunahitaji haraka.',
            null,
          ]),
          customer: { name: buyer.name, phone: buyer.phone, email: buyer.email },
          delivery: zone
            ? { method: 'DELIVERY', zoneId: zone.id, address: { area: pick(zone.areas) } }
            : { method: 'PICKUP' },
        },
        meta,
      );
      // Never before the period the orders cover (--days).
      const daysAgo = Math.min(
        opts.days - 1,
        stage === 'DONE' ? int(8, 60) : stage === 'SUBMITTED' ? int(0, 2) : int(1, 6),
      );
      const submittedAt = timeOnDay(daysAgo);
      const paidAt = new Date(
        Math.min(submittedAt.getTime() + int(2, 30) * HOUR, Date.now() - 10 * 60_000),
      );
      if (stage === 'REJECTED') {
        c = await custom.rejectCustomOrder(
          staff.manager,
          c._id,
          'Muundo hauna ubora wa kutosha kuchapisha',
        );
      } else if (stage !== 'SUBMITTED') {
        const quoteIt = async () => {
          const preview = await privateUpload(
            'preview',
            await shirtPhoto({ hex: COLOURS[colourKey]!.hex, design, vNeck: blank.def.vNeck }),
            'preview.png',
            staff,
          );
          return custom.quoteCustomOrder(staff.manager, c._id, {
            shirtUnitPrice: blank.def.price,
            printUnitPrice: pick([6_000, 8_000, 10_000, 12_000]),
            designFee: pick([0, 5_000, 10_000]),
            previewUploadId: preview.id,
            note: chance(0.5) ? 'Bei inajumuisha uchapishaji wa DTF.' : null,
          });
        };
        c = await quoteIt();
        const buyerArgs = { publicCode: c.publicCode, phone: buyer.phone };
        if (stage === 'CHANGES_REQUESTED') {
          c = await custom.requestCustomChanges(
            { ...buyerArgs, message: 'Naomba maandishi yawe makubwa zaidi.' },
            meta,
          );
        } else if (stage === 'CANCELLED') {
          c = await custom.cancelCustomOrder(staff.manager, c._id, 'Mteja ameacha oda');
        } else if (stage !== 'QUOTED') {
          const version = c.quotes.at(-1)!.version;
          c = await custom.approveCustomQuote(
            { ...buyerArgs, version, payChoice: chance(0.7) ? 'DEPOSIT' : 'FULL' },
            meta,
          );
          if (stage !== 'APPROVED') {
            c = await custom.payCustomOrder(buyerArgs, meta);
            const custOrder = await CustomOrderModel.findById(c._id).lean<CustomOrderRecord>();
            await answerPrompt(custOrder!.orderId!, 'SUCCEEDED');
            if (['IN_PRINTING', 'PRINTED', 'PACKED', 'DONE'].includes(stage)) {
              c = await custom.updateCustomPrintStatus(staff.printer, c._id, 'IN_PRINTING');
            }
            if (['PRINTED', 'PACKED', 'DONE'].includes(stage)) {
              c = await custom.updateCustomPrintStatus(staff.printer, c._id, 'PRINTED');
            }
            const order = await reload(custOrder!.orderId!);
            if (stage === 'PACKED') {
              await processing.updateOrderStatus(staff.orderStaff, order._id, { status: 'PACKED' });
            } else if (stage === 'DONE') {
              await processOrder(order, 'DONE', staff);
            }
            await moveOrderTo(order, paidAt);
          }
        }
      }
      const fresh = (await CustomOrderModel.findById(c._id).lean<CustomOrderRecord>())!;
      const waiting = ['SUBMITTED', 'QUOTED', 'CHANGES_REQUESTED', 'APPROVED'].includes(stage);
      // Waiting on someone now: at most 2 days back, so its quote has not run out.
      const ms = Math.max(
        submittedAt.getTime() - fresh.createdAt.getTime(),
        waiting ? -2 * DAY : -Infinity,
      );
      await shiftDocs('custom_orders', { _id: c._id }, ms);
      await shiftDocs('notification_outbox', { entityId: c._id.toHexString() }, ms);
      made++;
    } catch (err) {
      countSkip(skipped, `custom:${errorCodeOf(err)}`);
    }
  }
  return made;
}

// --- the whole run --------------------------------------------------------------------------------

export async function seedDemo(owner: StaffActor, opts: DemoOptions): Promise<DemoSummary> {
  rnd = prng(opts.seed);
  photoCount = 0;
  const skipped: Record<string, number> = {};
  await clearRateLimits();

  const roles = await seedStaff(owner, opts.staffPassword, opts.log);
  const staff: Staff = { owner, ...roles };

  await seedSettings(owner, opts.log);
  const zones = await seedZones(owner);
  const { products } = posConnected()
    ? await seedCatalogueFromPos(owner, opts.log)
    : await seedCatalogue(owner, productDefs(opts.productLimit), opts.log);
  await seedContent(owner, products, opts.log);
  const codes = await seedDiscounts(owner);
  const allVariants = products.flatMap((p) => p.variants);
  const buyers = makeBuyers(Math.max(20, Math.round(opts.orders / 3)));

  // Web orders, oldest first (order numbers then follow the dates).
  const weights = dayWeights(opts.days);
  const dayOf = () =>
    weighted(
      weights.map((w, d) => [d, w] as const),
      ([, w]) => w,
    )[0];
  // With the POS connected the stock is the POS's: demo orders would hold and sell real shirts
  // there, so the demo then builds the catalogue and content only.
  const withOrders = !posConnected();
  if (!withOrders) opts.log('POS connected: no demo orders (they would hold and sell POS stock)');
  const days = withOrders ? Array.from({ length: opts.orders }, dayOf).sort((a, b) => b - a) : [];
  let placed = 0;
  const usedWelcome = new Set<string>();
  for (const [i, daysAgo] of days.entries()) {
    if (i % 40 === 0) await clearRateLimits();
    if (i % 100 === 0) opts.log(`orders: ${i}/${days.length}`);
    const pool = sellable(allVariants, () => true);
    if (pool.length === 0) break;
    const isDelivery = chance(0.65);
    const zone = isDelivery ? weighted(zones, (z) => (z.pod ? 3 : 1)) : null;
    const job: OrderJob = {
      daysAgo,
      buyer: pickBuyer(buyers),
      lines: linesFor(pool),
      zone,
      payOnDelivery: chance(0.5),
      discountCode: null,
      liveCode: null,
    };
    if (chance(0.12)) {
      // KARIBU10 is once per phone: a buyer who used it tries another code.
      const code = pick(codes);
      job.discountCode =
        code === 'KARIBU10' && usedWelcome.has(job.buyer.phone) ? 'BONGO3000' : code;
      if (job.discountCode === 'KARIBU10') usedWelcome.add(job.buyer.phone);
    }
    const order = await runOrder(job, staff, skipped);
    if (!order) continue;
    placed++;
    const fate = fateFor(daysAgo, Boolean(zone));
    try {
      await finishOrder(order, job, fate, staff);
    } catch (err) {
      countSkip(skipped, `after:${errorCodeOf(err)}`);
    }
    // A pending order stays as it is: just placed, its hold still running.
    if (fate !== 'PENDING') await moveOrderTo(order, timeOnDay(daysAgo));
  }

  let liveOrders = 0;
  let customOrders = 0;
  if (withOrders) {
    opts.log('TikTok live sessions');
    liveOrders = await seedLive(products, allVariants, buyers, zones, opts, staff, skipped);
    opts.log('custom orders');
    customOrders = await seedCustomOrders(products, buyers, zones, opts, staff, skipped);
  }

  opts.log('finishing: customers, messages, carts');
  // Each customer's first and last order from the (moved) orders.
  const spans = await OrderModel.aggregate<{ _id: Types.ObjectId; first: Date; last: Date }>([
    { $group: { _id: '$customerId', first: { $min: '$createdAt' }, last: { $max: '$createdAt' } } },
  ]);
  for (const s of spans) {
    await db()
      .collection('customers')
      .updateOne(
        { _id: s._id },
        { $set: { firstOrderAt: s.first, lastOrderAt: s.last, createdAt: s.first } },
      );
  }
  // The demo never sends anything: every queued message counts as sent when it was written.
  await db()
    .collection('notification_outbox')
    .updateMany({ status: 'PENDING' }, [
      { $set: { status: 'SENT', sentAt: '$createdAt', attempts: 1, nextAttemptAt: '$createdAt' } },
    ]);
  await db().collection('carts').deleteMany({});
  await clearRateLimits();

  return {
    products: products.length,
    variants: allVariants.length,
    photos: photoCount,
    orders: placed,
    liveOrders,
    customOrders,
    customers: await db().collection('customers').countDocuments(),
    skipped,
  };
}
