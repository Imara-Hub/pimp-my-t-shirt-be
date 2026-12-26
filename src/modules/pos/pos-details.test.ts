import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { familyFromHex, posColourLook, posColourName } from '../../shared/pos-colours.js';
import { AuditEntryModel } from '../audit/model.js';
import {
  CategoryModel,
  ProductModel,
  VariantModel,
  type CategoryRecord,
  type ProductRecord,
} from '../catalogue/model.js';
import { createPrintedProduct, retireHiddenByPos } from '../catalogue/pos-products.js';
import * as catalogue from '../catalogue/service.js';
import { ShopSettingsModel } from '../settings/model.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { StockMovementModel } from '../stock/model.js';
import { UploadModel } from '../uploads/model.js';
import { PosSyncStateModel } from './model.js';
import { syncFromPos } from './service.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { newCategory, readyPhoto, text } from '../../../test/helpers/catalogue.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { connectPos, FakePos } from '../../../test/helpers/fake-pos.js';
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
  await ShopSettingsModel.deleteMany({});
  await ProductModel.db.collection('categories').deleteMany({});
  await StockMovementModel.collection.deleteMany({});
  await ProductModel.db.collection('product_slugs').deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await resetRateLimits();
  manager = await insertStaff('MANAGER');
});

const linked = (posId = 'p1') =>
  ProductModel.findOne({ 'pos.productId': posId }).lean<ProductRecord>();

/** A POS product made with two picked colours and no stock yet. */
function newPosShirt(categoryId = 'cat-plain') {
  pos.product({
    id: 'p1',
    code: 'RN1',
    name: 'Classic round neck',
    categoryId,
    colours: [
      { name: 'Navy blue', key: 'NAVY-BLUE', hex: '#000080' },
      { name: 'Sunset', key: 'SUNSET', hex: '#FF7F00' },
    ],
  });
}

describe('colours from the POS', () => {
  it('arrive before any stock, with the picked swatch and a colour group from the name or the swatch', async () => {
    newPosShirt();
    await syncFromPos();

    const product = (await linked())!;
    expect(product.colours.map((c) => [c.name.en, c.posColourKey, c.family, c.hex])).toEqual([
      ['Navy blue', 'NAVY-BLUE', 'NAVY', '#000080'],
      ['Sunset', 'SUNSET', 'ORANGE', '#ff7f00'],
    ]);
    expect(await VariantModel.countDocuments({ productId: product._id })).toBe(0);
  });

  it('follow the POS: a new swatch or spelling, a new colour, and a removed colour with nothing on sale (photos freed)', async () => {
    newPosShirt();
    await syncFromPos();
    const before = (await linked())!;
    const photo = await readyPhoto();
    await catalogue.setColourPhotos(actorOf(manager), before._id, before.colours[1]!._id, [photo]);

    pos.change('p1', {
      colours: [
        { name: 'Navy Blue', key: 'NAVY-BLUE', hex: '#1F2A44' },
        { name: 'Red', key: 'RED', hex: '#C62828' },
      ],
    });
    await syncFromPos();

    const after = (await linked())!;
    expect(after.colours.map((c) => [c.name.en, c.family, c.hex])).toEqual([
      ['Navy Blue', 'NAVY', '#1f2a44'],
      ['Red', 'RED', '#c62828'],
    ]);
    // The same colour keeps its id (and so its photos and sizes).
    expect(after.colours[0]!._id.equals(before.colours[0]!._id)).toBe(true);
    expect((await UploadModel.findById(photo).lean())?.attachedTo).toBeNull();
    expect(await AuditEntryModel.countDocuments({ action: 'product.pos_colours' })).toBeGreaterThan(
      0,
    );
  });

  it('keeps a colour the POS dropped while sizes of it are here', async () => {
    newPosShirt();
    pos.variant({
      id: 'v1',
      productId: 'p1',
      sku: 'RN1-SUNSET-M',
      colour: 'Sunset',
      colourKey: 'SUNSET',
    });
    await syncFromPos();

    pos.change('p1', { colours: [{ name: 'Navy blue', key: 'NAVY-BLUE', hex: '#000080' }] });
    await syncFromPos();

    expect((await linked())!.colours.map((c) => c.posColourKey)).toEqual(['NAVY-BLUE', 'SUNSET']);
  });

  it('a colour first met on a delivery (no swatch picked) keeps the swatch it has here', async () => {
    pos.product({ id: 'p1', code: 'RN1', name: 'Classic round neck' });
    pos.variant({
      id: 'v1',
      productId: 'p1',
      sku: 'RN1-GREY-M',
      colour: 'Grey',
      colourKey: 'GREY',
    });
    await syncFromPos();
    expect((await linked())!.colours[0]).toMatchObject({ family: 'GREY', hex: '#8c8c8c' });

    pos.change('p1', { name: 'Classic tee' });
    await syncFromPos();
    expect((await linked())!.colours[0]).toMatchObject({ family: 'GREY', hex: '#8c8c8c' });
  });

  it('a design takes its plain shirt’s colour names and swatches, and keeps its own photos', async () => {
    newPosShirt();
    await syncFromPos();
    const base = (await linked())!;
    const made = await createPrintedProduct(actorOf(manager), {
      baseProductId: base._id.toString(),
      name: text('Simba print'),
      printFee: 5_000,
    });
    const photo = await readyPhoto();
    await catalogue.setColourPhotos(actorOf(manager), made._id, made.colours[0]!._id, [photo]);

    pos.change('p1', {
      colours: [
        { name: 'Navy Blue', key: 'NAVY-BLUE', hex: '#1F2A44' },
        { name: 'Sunset', key: 'SUNSET', hex: '#FF7F00' },
      ],
    });
    await syncFromPos();

    const design = (await ProductModel.findById(made._id).lean<ProductRecord>())!;
    expect(design.colours.map((c) => [c.name.en, c.hex])).toEqual([
      ['Navy Blue', '#1f2a44'],
      ['Sunset', '#ff7f00'],
    ]);
    expect(design.colours[0]!.photos.map((p) => p.uploadId.toHexString())).toEqual([photo]);
  });
});

const categoryOf = async (posId = 'p1') => {
  const product = (await linked(posId))!;
  return product.categoryId
    ? CategoryModel.findById(product.categoryId).lean<CategoryRecord>()
    : null;
};

describe('categories from the POS', () => {
  it('each POS category becomes an online one, and its products go in it', async () => {
    pos.category({ id: 'cat-printed', name: 'Printed', active: true });
    newPosShirt();
    pos.product({ id: 'p2', code: 'RN2', name: 'Lion tee', categoryId: 'cat-printed' });
    await syncFromPos();

    expect(await categoryOf('p1')).toMatchObject({
      name: { sw: 'Plain', en: 'Plain' },
      posCategoryId: 'cat-plain',
      slug: 'plain',
      active: true,
    });
    expect(await categoryOf('p2')).toMatchObject({
      name: { en: 'Printed' },
      posCategoryId: 'cat-printed',
    });
    expect(await AuditEntryModel.countDocuments({ action: 'category.pos_create' })).toBe(2);

    // A product moved to another category in the POS moves here on the next sync.
    pos.change('p1', { categoryId: 'cat-printed' });
    await syncFromPos();
    expect((await categoryOf('p1'))?.posCategoryId).toBe('cat-printed');
    expect((await linked('p1'))!.pos?.categoryId).toBe('cat-printed');
  });

  it('a POS category takes the online category of the same name, keeping its picture and description', async () => {
    connectPos(null);
    const old = await newCategory(actorOf(manager), 'plain ');
    await catalogue.updateCategory(actorOf(manager), old._id, {
      description: text('Everyday tees'),
      imageUploadId: await readyPhoto('CATEGORY_IMAGE'),
    });
    const other = await newCategory(actorOf(manager), 'Kids');
    connectPos(pos.url);
    newPosShirt();
    await syncFromPos();

    const plain = (await categoryOf())!;
    expect(plain._id.equals(old._id)).toBe(true);
    expect(plain).toMatchObject({
      name: { sw: 'Plain', en: 'Plain' },
      description: { en: 'Everyday tees' },
      posCategoryId: 'cat-plain',
    });
    expect(plain.imageKey).not.toBeNull();
    // Categories that are not the POS's are switched off (audited); their products stay in them.
    expect(await CategoryModel.findById(other._id).lean<CategoryRecord>()).toMatchObject({
      active: false,
    });
    expect(await AuditEntryModel.countDocuments({ action: 'category.pos_off' })).toBe(1);
  });

  it('name and on/off follow the POS (audited); a second sync changes nothing', async () => {
    newPosShirt();
    await syncFromPos();
    pos.category({ id: 'cat-plain', name: 'Plain tees', active: false });
    await syncFromPos();
    expect(await categoryOf()).toMatchObject({
      name: { sw: 'Plain tees', en: 'Plain tees' },
      active: false,
    });
    const audits = await AuditEntryModel.countDocuments({ action: 'category.pos_sync' });
    expect(audits).toBe(1);
    await syncFromPos();
    expect(await AuditEntryModel.countDocuments({ action: 'category.pos_sync' })).toBe(audits);
  });

  it('online: no new categories, and a POS category keeps its name and switch; picture and description can change', async () => {
    newPosShirt();
    await syncFromPos();
    const plain = (await categoryOf())!;
    await expect(newCategory(actorOf(manager), 'Lions')).rejects.toMatchObject({
      code: 'POS_MANAGED',
    });
    await expect(
      catalogue.updateCategory(actorOf(manager), plain._id, { name: text('Basics') }),
    ).rejects.toMatchObject({ code: 'POS_MANAGED' });
    await expect(
      catalogue.updateCategory(actorOf(manager), plain._id, { active: false }),
    ).rejects.toMatchObject({ code: 'POS_MANAGED' });
    // The dashboard form sends every field: the same name and switch are fine.
    const saved = await catalogue.updateCategory(actorOf(manager), plain._id, {
      name: plain.name,
      active: true,
      description: text('Our plain shirts'),
      sortOrder: 2,
    });
    expect(saved).toMatchObject({
      description: { en: 'Our plain shirts' },
      sortOrder: 2,
      active: true,
    });
  });

  it("staff cannot change a POS product's category; a printed design's is picked here", async () => {
    pos.category({ id: 'cat-printed', name: 'Printed', active: true });
    newPosShirt();
    await syncFromPos();
    const printed = await CategoryModel.findOne({
      posCategoryId: 'cat-printed',
    }).lean<CategoryRecord>();
    await expect(
      catalogue.updateProduct(actorOf(manager), (await linked())!._id, {
        categoryId: printed!._id.toString(),
      }),
    ).rejects.toMatchObject({ code: 'POS_MANAGED' });

    const made = await createPrintedProduct(actorOf(manager), {
      baseProductId: (await linked())!._id.toString(),
      name: text('Simba print'),
      printFee: 5_000,
    });
    expect(made.categoryId).toBeNull();
    const moved = await catalogue.updateProduct(actorOf(manager), made._id, {
      categoryId: printed!._id.toString(),
    });
    expect(moved.categoryId?.equals(printed!._id)).toBe(true);
  });

  it('a category made here stays on while a printed design is on sale in it; it switches off once the design moves', async () => {
    connectPos(null);
    const own = await newCategory(actorOf(manager), 'Printed T-shirts');
    const empty = await newCategory(actorOf(manager), 'Kids');
    connectPos(pos.url);
    pos.product({ id: 'p1', code: 'RN1', name: 'Round neck' });
    pos.variant({ id: 'v1', productId: 'p1', sku: 'RN1-BLACK-M' });
    await syncFromPos();
    // No POS category of that name: switched off. Staff switch it back on for their designs.
    expect((await CategoryModel.findById(own._id).lean<CategoryRecord>())!.active).toBe(false);
    await catalogue.updateCategory(actorOf(manager), own._id, { active: true });
    const design = await createPrintedProduct(actorOf(manager), {
      baseProductId: (await linked())!._id.toString(),
      name: text('Simba print'),
      printFee: 5_000,
      categoryId: own._id.toString(),
    });
    for (const c of design.colours) {
      await catalogue.setColourPhotos(actorOf(manager), design._id, c._id, [await readyPhoto()]);
    }
    await catalogue.setProductStatus(actorOf(manager), design._id, 'PUBLISHED');

    await syncFromPos();
    // Kept on: the design stays in the shop. The empty one is off.
    expect((await CategoryModel.findById(own._id).lean<CategoryRecord>())!.active).toBe(true);
    expect((await CategoryModel.findById(empty._id).lean<CategoryRecord>())!.active).toBe(false);
    const shop = await catalogue.listPublicProducts({ first: 10 });
    expect(shop.edges.map((e) => e.node.name.en)).toContain('Simba print');

    // Moved to a POS category: the next sync switches the old one off.
    const plain = (await categoryOf())!;
    await catalogue.updateProduct(actorOf(manager), design._id, {
      categoryId: plain._id.toString(),
    });
    await syncFromPos();
    expect((await CategoryModel.findById(own._id).lean<CategoryRecord>())!.active).toBe(false);
  });

  it('a POS that sends no categories leaves the online ones as they are', async () => {
    connectPos(null);
    const old = await newCategory(actorOf(manager), 'Kids');
    connectPos(pos.url);
    pos.categories = [];
    newPosShirt();
    await syncFromPos();
    expect((await linked())!.categoryId).toBeNull();
    expect(await CategoryModel.findById(old._id).lean<CategoryRecord>()).toMatchObject({
      active: true,
    });
  });
});

describe('"was" price', () => {
  it('a POS price rise to or past the "was" price clears it (audited), on the shirt and its designs', async () => {
    pos.product({ id: 'p1', code: 'RN1', name: 'Round neck', price: 15_000 });
    await syncFromPos();
    const shirt = (await linked())!;
    await catalogue.updateProduct(actorOf(manager), shirt._id, { compareAtPrice: 20_000 });
    const design = await createPrintedProduct(actorOf(manager), {
      baseProductId: shirt._id.toString(),
      name: text('Simba print'),
      printFee: 5_000,
      compareAtPrice: 25_000,
    });

    // Still under the "was" price: kept.
    pos.change('p1', { price: 18_000 });
    await syncFromPos();
    expect((await linked())!).toMatchObject({ price: 18_000, compareAtPrice: 20_000 });
    expect(await ProductModel.findById(design._id).lean<ProductRecord>()).toMatchObject({
      price: 23_000,
      compareAtPrice: 25_000,
    });

    // At or past it: cleared, so later saves of the product are not refused.
    pos.change('p1', { price: 20_000 });
    await syncFromPos();
    expect((await linked())!).toMatchObject({ price: 20_000, compareAtPrice: null });
    expect(await ProductModel.findById(design._id).lean<ProductRecord>()).toMatchObject({
      price: 25_000,
      compareAtPrice: null,
    });
    const saved = await catalogue.updateProduct(actorOf(manager), shirt._id, {
      description: text('Soft cotton'),
      compareAtPrice: null,
    });
    expect(saved.description?.en).toBe('Soft cotton');
  });
});

describe('colour names', () => {
  it('a listed colour gets its Swahili name; a typed one keeps its name in both languages', async () => {
    newPosShirt();
    await syncFromPos();
    expect((await linked())!.colours.map((c) => c.name)).toEqual([
      { sw: 'Bluu bahari', en: 'Navy blue' },
      { sw: 'Sunset', en: 'Sunset' },
    ]);
    expect(posColourName(' Black ', 'BLACK')).toEqual({ sw: 'Nyeusi', en: 'Black' });
  });
});

describe('publishReadyProducts', () => {
  it('publishes every complete draft (audited) and lists the others with what they lack', async () => {
    newPosShirt();
    pos.variant({
      id: 'v1',
      productId: 'p1',
      sku: 'RN1-NAVY-BLUE-M',
      colour: 'Navy blue',
      colourKey: 'NAVY-BLUE',
    });
    pos.product({
      id: 'p2',
      code: 'RN2',
      name: 'Bare tee',
      colours: [{ name: 'Black', key: 'BLACK', hex: '#111111' }],
    });
    await syncFromPos();
    const ready = (await linked('p1'))!;
    await catalogue.setColourPhotos(actorOf(manager), ready._id, ready.colours[0]!._id, [
      await readyPhoto(),
    ]);

    const token = (await loginAs(app, manager.email)).accessToken;
    const res = await gql<{
      publishReadyProducts: {
        published: number;
        skipped: { product: { id: string }; missing: string[] }[];
      };
    }>(
      app,
      'mutation { publishReadyProducts { published skipped { product { id } missing } } }',
      {},
      { token },
    );

    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.publishReadyProducts).toEqual({
      published: 1,
      skipped: [
        {
          product: { id: (await linked('p2'))!._id.toString() },
          missing: ['activeVariant', 'photo'],
        },
      ],
    });
    expect((await linked('p1'))!.status).toBe('PUBLISHED');
    expect(await AuditEntryModel.countDocuments({ action: 'product.status_change' })).toBe(1);

    const staff = await insertStaff('ORDER_STAFF');
    const denied = await gql(
      app,
      'mutation { publishReadyProducts { published } }',
      {},
      {
        token: (await loginAs(app, staff.email)).accessToken,
      },
    );
    expect(errorCode(denied)).toBe('FORBIDDEN');
  });
});

describe('retireHiddenByPos', () => {
  it('puts products an earlier sync moved to draft back on the storefront, once, not available only if still off in the POS', async () => {
    newPosShirt();
    pos.product({ id: 'p2', code: 'RN2', name: 'Off tee', active: false });
    await syncFromPos();
    // As an earlier sync left them: hidden, in DRAFT (p1 is on sale in the POS again but unchanged since).
    await ProductModel.updateMany(
      { 'pos.productId': { $in: ['p1', 'p2'] } },
      { $set: { hiddenByPos: true, status: 'DRAFT', posOffSale: false } },
    );

    expect(await retireHiddenByPos()).toBe(2);
    expect(await retireHiddenByPos()).toBe(0);
    expect(await linked('p1')).toMatchObject({
      status: 'PUBLISHED',
      posOffSale: false,
      hiddenByPos: false,
    });
    expect(await linked('p2')).toMatchObject({
      status: 'PUBLISHED',
      posOffSale: true,
      hiddenByPos: false,
    });
  });
});

describe('colour groups from a swatch', () => {
  it.each([
    ['#000000', 'BLACK'],
    ['#FFFFFF', 'WHITE'],
    ['#808080', 'GREY'],
    ['#C62828', 'RED'],
    ['#6D1B2B', 'MAROON'],
    ['#FF7F00', 'ORANGE'],
    ['#6D4C41', 'BROWN'],
    ['#F5C518', 'YELLOW'],
    ['#E8DCC4', 'BEIGE'],
    ['#2E7D32', 'GREEN'],
    ['#2F6FD6', 'BLUE'],
    ['#1F2A44', 'NAVY'],
    ['#6A3D9A', 'PURPLE'],
    ['#E78AA8', 'PINK'],
  ] as const)('%s is %s', (hex, family) => {
    expect(familyFromHex(hex)).toBe(family);
  });

  it('a name that says the group wins over the swatch', () => {
    expect(posColourLook('NAVY-BLUE', '#2F6FD6')).toEqual({ family: 'NAVY', hex: '#2f6fd6' });
    expect(posColourLook('SUNSET', null)).toEqual({ family: 'MULTI', hex: '#9e9e9e' });
  });
});
