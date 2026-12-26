import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { withTransaction } from '../../lib/transactions.js';
import { AuditEntryModel } from '../audit/model.js';
import {
  CategoryModel,
  ProductModel,
  VariantModel,
  type CategoryRecord,
  type ProductRecord,
  type VariantRecord,
} from '../catalogue/model.js';
import { createPrintedProduct } from '../catalogue/pos-products.js';
import * as catalogue from '../catalogue/service.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import * as stock from '../stock/service.js';
import { PosUnavailableError } from './client.js';
import { PosSyncStateModel } from './model.js';
import { posSyncStatus, runPosSyncJob, syncFromPos } from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { readyPhoto, text } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { connectPos, FAKE_POS_KEY, FakePos } from '../../../test/helpers/fake-pos.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';

const app = createApp();
const pos = new FakePos();
let manager: StaffRecord;

beforeAll(async () => {
  await connectTestDb();
  await pos.start();
});
afterAll(async () => {
  connectPos(null);
  await pos.stop();
  await disconnectTestDb();
});
beforeEach(async () => {
  pos.reset();
  connectPos(pos.url);
  await ProductModel.deleteMany({});
  await VariantModel.deleteMany({});
  await PosSyncStateModel.deleteMany({});
  await StaffModel.deleteMany({});
  // Movements and audit entries are insert-only: cleared through the raw collection.
  await StockMovementModel.collection.deleteMany({});
  await ProductModel.db.collection('product_slugs').deleteMany({});
  await ProductModel.db.collection('stock_reservations').deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await resetRateLimits();
  manager = await insertStaff('MANAGER');
});
afterEach(() => connectPos(pos.url));

/** A POS round neck (RN1) in Black M and L, and Navy blue M. */
function shopShirt() {
  pos.product({ id: 'p1', code: 'RN1', name: 'Classic round neck', price: 15_000, cost: 8_000 });
  pos.variant({ id: 'v1', productId: 'p1', sku: 'RN1-BLACK-M', size: 'M', onHand: 10 });
  pos.variant({ id: 'v2', productId: 'p1', sku: 'RN1-BLACK-L', size: 'L', onHand: 4, reserved: 1 });
  pos.variant({
    id: 'v3',
    productId: 'p1',
    sku: 'RN1-NAVY-BLUE-M',
    size: 'M',
    colour: 'Navy blue',
    colourKey: 'NAVY-BLUE',
    onHand: 2,
  });
}

const linked = (posId = 'p1') =>
  ProductModel.findOne({ 'pos.productId': posId }).lean<ProductRecord>();
const variantBySku = (sku: string) => VariantModel.findOne({ sku }).lean<VariantRecord>();

/** Gives the synced product a photo and publishes it, as staff would (a design goes in Plain). */
async function publish(product: ProductRecord): Promise<ProductRecord> {
  const actor = actorOf(manager);
  if (!product.categoryId) {
    const plain = (await CategoryModel.findOne({
      posCategoryId: 'cat-plain',
    }).lean<CategoryRecord>())!;
    await catalogue.updateProduct(actor, product._id, { categoryId: plain._id.toString() });
  }
  await catalogue.setColourPhotos(actor, product._id, product.colours[0]!._id, [
    await readyPhoto(),
  ]);
  return catalogue.setProductStatus(actor, product._id, 'PUBLISHED');
}

describe('syncFromPos: products from the POS', () => {
  it('makes a draft per POS product: POS name, price and cost, colours guessed, POS SKUs and stock', async () => {
    shopShirt();
    const result = await syncFromPos();
    expect(result).toEqual({ products: 1, variants: 3, created: 1, skipped: 0, failed: 0 });
    expect(pos.requests).toEqual([{ since: null, key: FAKE_POS_KEY, op: 'onlineCatalogue' }]);

    const product = (await linked())!;
    expect(product).toMatchObject({
      name: { sw: 'Classic round neck', en: 'Classic round neck' },
      slug: 'classic-round-neck',
      status: 'DRAFT',
      price: 15_000,
      cost: 8_000,
      pos: { productId: 'p1', code: 'RN1', type: 'ROUND_NECK', active: true },
      sizes: ['M', 'L'],
    });
    expect(product.colours.map((c) => [c.name.en, c.family, c.posColourKey])).toEqual([
      ['Black', 'BLACK', 'BLACK'],
      ['Navy blue', 'NAVY', 'NAVY-BLUE'],
    ]);
    expect(await variantBySku('RN1-BLACK-L')).toMatchObject({
      posVariantId: 'v2',
      posSku: 'RN1-BLACK-L',
      price: null,
      onHand: 4,
      reserved: 1,
    });
    const movements = await StockMovementModel.find({ type: 'POS_SYNC' }).lean();
    expect(movements).toHaveLength(3);
    expect(await AuditEntryModel.countDocuments({ action: 'product.pos_create' })).toBe(1);
  });

  it('reads only what changed next time and copies the POS changes exactly (audited)', async () => {
    shopShirt();
    const first = await syncFromPos();
    expect(first?.created).toBe(1);

    pos.change('p1', { price: 17_000, name: 'Classic tee' });
    // Three sold at the till; the POS's reserved counts every hold, the online shop's too.
    pos.change('v1', { onHand: 7, reserved: 1 });
    const second = await syncFromPos();
    // Only what changed since the last read (with a short overlap, read again harmlessly).
    expect(second).toMatchObject({ products: 1, created: 0, failed: 0 });
    expect(pos.requests[1]!.since).not.toBeNull();

    const product = (await linked())!;
    expect(product).toMatchObject({
      price: 17_000,
      name: { en: 'Classic tee', sw: 'Classic tee' },
    });
    expect(product.slug).toBe('classic-round-neck');
    expect(await variantBySku('RN1-BLACK-M')).toMatchObject({
      onHand: 7,
      reserved: 1,
      posStockVersion: pos.variants.find((v) => v.id === 'v1')!.stockVersion,
    });
    const audit = await AuditEntryModel.findOne({ action: 'product.pos_sync' }).lean();
    expect(audit).toMatchObject({
      actorType: 'SYSTEM',
      before: { price: 15_000 },
      after: { price: 17_000 },
    });
  });

  it('stock from the POS is never reserved here without its POS hold', async () => {
    shopShirt();
    await syncFromPos();
    const navy = (await variantBySku('RN1-NAVY-BLUE-M'))!;
    await expect(
      withTransaction((s) =>
        stock.reserveStock({ lines: [{ variantId: navy._id, quantity: 1 }] }, s),
      ),
    ).rejects.toThrow(/POS hold/);
    expect(await variantBySku('RN1-NAVY-BLUE-M')).toMatchObject({ onHand: 2, reserved: 0 });
  });

  it('reading the same change twice changes nothing more', async () => {
    shopShirt();
    await syncFromPos();
    await PosSyncStateModel.updateOne({ _id: 'catalogue' }, { since: null });
    await syncFromPos();
    expect(await ProductModel.countDocuments()).toBe(1);
    expect(await VariantModel.countDocuments()).toBe(3);
    expect(await StockMovementModel.countDocuments({ type: 'POS_SYNC' })).toBe(3);
  });

  it('adds new POS sizes and colours to the product', async () => {
    shopShirt();
    await syncFromPos();
    pos.variant({
      id: 'v4',
      productId: 'p1',
      sku: 'RN1-WHITE-XL',
      colour: 'White',
      colourKey: 'WHITE',
      size: 'XL',
      onHand: 3,
    });
    await syncFromPos();
    const product = (await linked())!;
    expect(product.sizes).toEqual(['M', 'L', 'XL']);
    expect(product.colours.map((c) => c.family)).toEqual(['BLACK', 'NAVY', 'WHITE']);
    expect(await variantBySku('RN1-WHITE-XL')).toMatchObject({ onHand: 3 });
  });

  it('an unpriced POS product waits; once priced it arrives', async () => {
    pos.product({ id: 'p2', code: 'OS1', name: 'Oversized tee', type: 'OVERSIZED', price: 0 });
    pos.variant({ id: 'v9', productId: 'p2', sku: 'OS1-BLACK-L', size: 'L' });
    expect(await syncFromPos()).toMatchObject({ created: 0, skipped: 1 });
    expect(await linked('p2')).toBeNull();
    pos.change('p2', { price: 30_000 });
    expect(await syncFromPos()).toMatchObject({ created: 1 });
    expect(await linked('p2')).toMatchObject({ price: 30_000, pos: { type: 'OVERSIZED' } });
  });

  it('a POS product switched off stays on the storefront as not available, and cannot be bought', async () => {
    shopShirt();
    await syncFromPos();
    const published = await publish((await linked())!);
    const m = (await variantBySku('RN1-BLACK-M'))!;

    pos.change('p1', { active: false });
    await syncFromPos();
    expect(await linked()).toMatchObject({ status: 'PUBLISHED', posOffSale: true });
    expect((await catalogue.loadSaleViews([m._id])).get(m._id.toHexString())?.sellable).toBe(false);
    const shown = await gql<{
      product: { onSale: boolean; inStock: boolean; variants: { inStock: boolean }[] };
    }>(
      app,
      `query ($slug: String!) { product(slug: $slug) { onSale inStock variants { inStock } } }`,
      { slug: published.slug },
    );
    expect(shown.body.data?.product).toMatchObject({ onSale: false, inStock: false });
    expect(shown.body.data?.product.variants.every((v) => !v.inStock)).toBe(true);
    expect(await AuditEntryModel.countDocuments({ action: 'product.pos_off_sale' })).toBe(1);

    pos.change('p1', { active: true });
    await syncFromPos();
    expect(await linked()).toMatchObject({ status: 'PUBLISHED', posOffSale: false });
    expect((await catalogue.loadSaleViews([m._id])).get(m._id.toHexString())?.sellable).toBe(true);
  });

  it('a draft cannot be published while the POS has it off sale', async () => {
    shopShirt();
    pos.change('p1', { active: false });
    await syncFromPos();
    const product = (await linked())!;
    const actor = actorOf(manager);
    await catalogue.setColourPhotos(actor, product._id, product.colours[0]!._id, [
      await readyPhoto(),
    ]);
    await expect(catalogue.setProductStatus(actor, product._id, 'PUBLISHED')).rejects.toMatchObject(
      {
        code: 'PRODUCT_INCOMPLETE',
        extensions: { details: { missing: ['posOnSale'] } },
      },
    );
  });
});

describe('syncFromPos: when the POS cannot be read', () => {
  it('a POS that is down changes nothing here and the next read starts from the same point', async () => {
    shopShirt();
    await syncFromPos();
    const since = (await PosSyncStateModel.findById('catalogue').lean())!.since;
    pos.change('v1', { onHand: 1 });
    pos.mode = 'down';
    await expect(syncFromPos()).rejects.toMatchObject({ reason: 'UNREACHABLE' });
    expect(await variantBySku('RN1-BLACK-M')).toMatchObject({ onHand: 10 });
    const state = (await PosSyncStateModel.findById('catalogue').lean())!;
    expect(state.since).toEqual(since);
    expect(state.lastError).toMatch(/unreachable/);
    // The job only warns: the shop keeps working with its last copy.
    await expect(runPosSyncJob()).resolves.toBeNull();

    pos.mode = 'up';
    await syncFromPos();
    expect(await variantBySku('RN1-BLACK-M')).toMatchObject({ onHand: 1 });
    expect((await posSyncStatus()).lastError).toBeNull();
  });

  it('a wrong key is REFUSED, a strange answer is BAD_ANSWER; the key is never in the error', async () => {
    connectPos(pos.url, 'wrong-key-wrong-key-wrong-key-wrong-key');
    const refused = await syncFromPos().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PosUnavailableError);
    expect(refused).toMatchObject({ reason: 'REFUSED' });
    expect(String((refused as Error).message)).not.toContain('wrong-key');

    connectPos(pos.url);
    pos.mode = 'bad';
    await expect(syncFromPos()).rejects.toMatchObject({ reason: 'BAD_ANSWER' });
  });

  it('two servers syncing at once: one reads, nothing is made twice', async () => {
    shopShirt();
    const results = await Promise.all([syncFromPos(), syncFromPos(), syncFromPos()]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await ProductModel.countDocuments()).toBe(1);
    expect(await StockMovementModel.countDocuments({ type: 'POS_SYNC' })).toBe(3);
  });

  it('does nothing when the POS is not connected', async () => {
    connectPos(null);
    expect(await syncFromPos()).toBeNull();
    expect(pos.requests).toHaveLength(0);
  });
});

describe('what comes from the POS is changed there', () => {
  it('name, price, cost, sizes, colours and stock are POS_MANAGED; shop-window fields are not', async () => {
    shopShirt();
    await syncFromPos();
    const actor = actorOf(manager);
    const product = (await linked())!;
    const m = (await variantBySku('RN1-BLACK-M'))!;
    const refused = async (p: Promise<unknown>) =>
      expect(p).rejects.toMatchObject({ code: 'POS_MANAGED' });

    await refused(
      catalogue.createProduct(actor, {
        name: text('Tee'),
        categoryId: product.categoryId!.toString(),
        price: 1000,
      }),
    );
    await refused(catalogue.updateProduct(actor, product._id, { name: text('Other') }));
    await refused(catalogue.updateProduct(actor, product._id, { price: 1000 }));
    await refused(catalogue.updateProduct(actor, product._id, { cost: 1 }));
    await refused(
      catalogue.addVariants(actor, product._id, [
        { colourId: product.colours[0]!._id.toString(), size: 'S' },
      ]),
    );
    await refused(
      catalogue.addProductColour(actor, product._id, {
        name: text('Red'),
        family: 'RED',
        hex: '#ff0000',
      }),
    );
    await refused(
      catalogue.updateProductColour(actor, product._id, product.colours[0]!._id, {
        name: text('Jet'),
      }),
    );
    await refused(
      catalogue.updateProductColour(actor, product._id, product.colours[1]!._id, {
        family: 'BLUE',
        hex: '#123456',
      }),
    );
    await refused(catalogue.updateVariant(actor, m._id, { price: 1000 }));
    await refused(catalogue.updateVariant(actor, m._id, { sku: 'NEW-SKU' }));
    await refused(
      stock.receiveStock(actor, { variantId: m._id.toString(), quantity: 1, reason: 'NEW_STOCK' }),
    );
    await refused(
      stock.adjustStock(actor, {
        variantId: m._id.toString(),
        countedOnHand: 3,
        reason: 'STOCK_COUNT',
      }),
    );
    await refused(
      stock.writeOffStock(actor, { variantId: m._id.toString(), quantity: 1, reason: 'DAMAGED' }),
    );

    const edited = await catalogue.updateProduct(actor, product._id, {
      description: text('Soft cotton'),
      slug: 'soft-round-neck',
      compareAtPrice: 20_000,
    });
    expect(edited).toMatchObject({ slug: 'soft-round-neck', compareAtPrice: 20_000 });
    expect(
      (await catalogue.updateVariant(actor, m._id, { lowStockThreshold: 2 })).variant
        .lowStockThreshold,
    ).toBe(2);
  });

  it('staff GraphQL: posSyncStatus and syncFromPos for MANAGER and OWNER only; the product shows its POS link', async () => {
    shopShirt();
    const staff = await insertStaff('ORDER_STAFF');
    const staffToken = (await loginAs(app, staff.email)).accessToken;
    const token = (await loginAs(app, manager.email)).accessToken;
    expect(
      errorCode(await gql(app, '{ posSyncStatus { connected } }', {}, { token: staffToken })),
    ).toBe('FORBIDDEN');
    expect(errorCode(await gql(app, 'mutation { syncFromPos { status { connected } } }', {}))).toBe(
      'UNAUTHENTICATED',
    );

    const now = await gql<{
      syncFromPos: {
        result: { created: number };
        status: { connected: boolean; linkedProducts: number };
      };
    }>(
      app,
      'mutation { syncFromPos { result { created } status { connected linkedProducts lastError } } }',
      {},
      { token },
    );
    expect(now.body.data?.syncFromPos).toEqual({
      result: { created: 1 },
      status: { connected: true, linkedProducts: 1, lastError: null },
    });
    const id = (await linked())!._id.toString();
    const read = await gql<{ catalogueProduct: Record<string, unknown> }>(
      app,
      `query ($id: ID!) { catalogueProduct(id: $id) { category { id } posOffSale categoryFromPos pos { code type name onSale } variants { sku posSku onHand } } }`,
      { id },
      { token },
    );
    expect(read.body.data?.catalogueProduct).toMatchObject({
      category: { id: (await linked())!.categoryId!.toString() },
      posOffSale: false,
      categoryFromPos: true,
      pos: {
        code: 'RN1',
        type: 'ROUND_NECK',
        name: 'Classic round neck',
        onSale: true,
      },
    });

    connectPos(null);
    const off = await gql(app, 'mutation { syncFromPos { status { connected } } }', {}, { token });
    expect(errorCode(off)).toBe('POS_UNAVAILABLE');
    expect(off.body.errors?.[0]?.extensions).toMatchObject({
      details: { reason: 'NOT_CONFIGURED' },
    });
  });
});

describe('printed-on-demand designs', () => {
  async function design(printFee = 10_000) {
    shopShirt();
    await syncFromPos();
    const base = (await linked())!;
    const made = await createPrintedProduct(actorOf(manager), {
      baseProductId: base._id.toString(),
      name: text('Simba print', 'Chapa Simba'),
      printFee,
    });
    return { base, made };
  }

  it('has the plain shirt’s sizes, colours and stock; costs its POS price + print fee', async () => {
    const { made } = await design();
    expect(made).toMatchObject({
      name: { en: 'Simba print' },
      status: 'DRAFT',
      price: 25_000,
      cost: 8_000,
      printFee: 10_000,
      sizes: ['M', 'L'],
    });
    expect(made.colours.map((c) => c.posColourKey)).toEqual(['BLACK', 'NAVY-BLUE']);
    const variants = await VariantModel.find({ productId: made._id }).lean<VariantRecord[]>();
    expect(variants).toHaveLength(3);
    const l = variants.find((v) => v.posVariantId === 'v2')!;
    expect(l).toMatchObject({ posSku: 'RN1-BLACK-L', onHand: 4, reserved: 1 });
    expect(l.sku).toMatch(/^RN1-BLACK-L-P[0-9A-F]{6}$/);
  });

  it('follows the POS: price, new sizes and stock; the print fee changes only its own price', async () => {
    const { made } = await design();
    pos.change('p1', { price: 16_000, cost: 9_000 });
    pos.change('v2', { onHand: 2 });
    pos.variant({ id: 'v5', productId: 'p1', sku: 'RN1-BLACK-XL', size: 'XL', onHand: 5 });
    await syncFromPos();
    const after = (await ProductModel.findById(made._id).lean<ProductRecord>())!;
    expect(after).toMatchObject({ price: 26_000, cost: 9_000, sizes: ['M', 'L', 'XL'] });
    expect(
      await VariantModel.findOne({ productId: made._id, posVariantId: 'v2' }).lean(),
    ).toMatchObject({ onHand: 2 });

    const actor = actorOf(manager);
    expect(await catalogue.updateProduct(actor, made._id, { printFee: 12_000 })).toMatchObject({
      price: 28_000,
    });
    await expect(catalogue.updateProduct(actor, made._id, { price: 1 })).rejects.toMatchObject({
      code: 'POS_MANAGED',
    });
    await expect(
      catalogue.addVariants(actor, made._id, [
        { colourId: after.colours[0]!._id.toString(), size: 'S' },
      ]),
    ).rejects.toMatchObject({
      code: 'POS_MANAGED',
    });
    // Its name is its own: it is not a POS product.
    expect(await catalogue.updateProduct(actor, made._id, { name: text('Simba 2') })).toMatchObject(
      { name: { en: 'Simba 2' } },
    );
  });

  it('is not available while its plain shirt is off sale in the POS', async () => {
    const { made } = await design();
    await publish(made);
    pos.change('p1', { active: false });
    await syncFromPos();
    expect(await ProductModel.findById(made._id).lean()).toMatchObject({
      status: 'PUBLISHED',
      posOffSale: true,
    });
    pos.change('p1', { active: true });
    await syncFromPos();
    expect(await ProductModel.findById(made._id).lean()).toMatchObject({
      status: 'PUBLISHED',
      posOffSale: false,
    });
  });

  it('only on a plain POS shirt; a print fee only on designs', async () => {
    const { made, base } = await design();
    await expect(
      createPrintedProduct(actorOf(manager), {
        baseProductId: made._id.toString(),
        name: text('Twice'),
        printFee: 1,
      }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(
      catalogue.updateProduct(actorOf(manager), base._id, { printFee: 5 }),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });
});
