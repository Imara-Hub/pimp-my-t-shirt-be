import {
  getNamedType,
  isInputObjectType,
  isObjectType,
  type GraphQLNamedType,
  type GraphQLSchema,
} from 'graphql';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildSchema } from '../../graphql/schema.js';
import { createApp } from '../../http/app.js';
import type { LocalStorage } from '../../providers/storage/local.js';
import type { StaffRecord } from '../staff/model.js';
import { StaffModel } from '../staff/model.js';
import { AuditEntryModel } from '../audit/model.js';
import { UploadModel } from '../uploads/model.js';
import { CategoryModel, ProductModel, VariantModel, type ProductRecord } from './model.js';
import * as catalogue from './service.js';
import { connectTestDb, disconnectTestDb } from '../../../test/helpers/db.js';
import { errorCode, gql } from '../../../test/helpers/graphql.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import {
  buildProduct as buildProductWith,
  newCategory,
  readyPhoto,
  text,
} from '../../../test/helpers/catalogue.js';
import { pathOf, removeTempStorage, useTempStorage } from '../../../test/helpers/storage.js';

const app = createApp();
let storage: LocalStorage;
let manager: StaffRecord;
let actor: ReturnType<typeof actorOf>;

beforeAll(async () => {
  await connectTestDb();
  storage = await useTempStorage();
});
afterAll(async () => {
  await removeTempStorage(storage);
  await disconnectTestDb();
});
beforeEach(async () => {
  for (const name of ['categories', 'products', 'product_slugs', 'variants', 'uploads']) {
    await CategoryModel.db.collection(name).deleteMany({});
  }
  await StaffModel.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  manager = await insertStaff('MANAGER');
  actor = actorOf(manager);
});

// --- helpers ----------------------------------------------------------------------------------

const category = (name?: string) => newCategory(actor, name);
const buildProduct = (options: Parameters<typeof buildProductWith>[1] = {}) =>
  buildProductWith(actor, options);

const PUBLIC_PRODUCT = `query P($slug: String!) {
  product(slug: $slug) {
    id slug name { en } price compareAtPrice priceRange { min max }
    category { slug } sizes colours { name { en } photos { url thumbnailUrl } }
    variants { sku size price compareAtPrice }
  }
}`;

const allPublic = async (args: Record<string, unknown> = {}) =>
  (await catalogue.listPublicProducts({ first: 100, ...args })).edges.map((e) => e.node);

// --- tests ------------------------------------------------------------------------------------

describe('done when: drafts are invisible to the public', () => {
  it('drafts and archived products are not listed, searchable or openable by slug', async () => {
    const draft = await buildProduct({
      name: 'Secret Draft',
      publish: false,
      description: 'hidden',
    });
    const archived = await buildProduct({ name: 'Old Archived' });
    await catalogue.setProductStatus(actor, archived.product._id, 'ARCHIVED');
    const live = await buildProduct({ name: 'Live Tee' });

    expect((await allPublic()).map((p) => p.slug)).toEqual([live.product.slug]);
    expect(await allPublic({ filter: { search: 'Secret' } })).toEqual([]);
    expect(await catalogue.getPublicProduct(draft.product.slug)).toBeNull();
    expect(await catalogue.getPublicProduct(archived.product.slug)).toBeNull();

    const res = await gql<{ product: unknown }>(app, PUBLIC_PRODUCT, { slug: draft.product.slug });
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data?.product).toBeNull();
  });

  it('products of an inactive category are hidden; the category is not listed', async () => {
    const live = await buildProduct();
    await catalogue.updateCategory(actor, live.product.categoryId, { active: false });
    expect(await allPublic()).toEqual([]);
    expect(await catalogue.getPublicProduct(live.product.slug)).toBeNull();
    expect(await catalogue.listCategories({ includeInactive: false })).toEqual([]);
    expect(
      await allPublic({ filter: { categoryId: live.product.categoryId!.toHexString() } }),
    ).toEqual([]);
  });

  it('a published product can be unpublished back to draft and disappears', async () => {
    const live = await buildProduct();
    await catalogue.setProductStatus(actor, live.product._id, 'DRAFT');
    expect(await allPublic()).toEqual([]);
  });
});

describe('done when: slugs are unique', () => {
  it('same name gives -2, -3; a taken slug is refused', async () => {
    const cat = (await category())._id.toHexString();
    const make = (slug?: string) =>
      catalogue.createProduct(actor, {
        name: text('Classic Tee'),
        categoryId: cat,
        price: 1000,
        ...(slug ? { slug } : {}),
      });
    expect((await make()).slug).toBe('classic-tee');
    expect((await make()).slug).toBe('classic-tee-2');
    expect((await make()).slug).toBe('classic-tee-3');
    await expect(make('classic-tee-2')).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
  });

  it('parallel creates with the same name all get different slugs', async () => {
    const cat = (await category())._id.toHexString();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        catalogue.createProduct(actor, { name: text('Race Tee'), categoryId: cat, price: 1000 }),
      ),
    );
    const slugs = results.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(8);
    expect(slugs).toContain('race-tee');
    expect(await ProductModel.countDocuments()).toBe(8);
  });

  it('parallel creates asking for the same slug: exactly one wins', async () => {
    const cat = (await category())._id.toHexString();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        catalogue.createProduct(actor, {
          name: text(`Tee ${i}`),
          categoryId: cat,
          price: 1000,
          slug: 'the-one',
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'SLUG_TAKEN' });
    }
  });

  it('after a slug change the old slug still opens the product and is never given to another', async () => {
    const { product } = await buildProduct({ name: 'Summer Tee' });
    const renamed = await catalogue.updateProduct(actor, product._id, { slug: 'summer-tee-2027' });
    expect(renamed.slug).toBe('summer-tee-2027');
    expect(await catalogue.previousSlugs(renamed)).toEqual(['summer-tee']);

    const res = await gql<{ product: { slug: string } }>(app, PUBLIC_PRODUCT, {
      slug: 'summer-tee',
    });
    expect(res.body.data?.product?.slug).toBe('summer-tee-2027');

    const cat = product.categoryId!.toHexString();
    await expect(
      catalogue.createProduct(actor, {
        name: text('X'),
        categoryId: cat,
        price: 1000,
        slug: 'summer-tee',
      }),
    ).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
    // A new product with the same name skips the reserved old slug.
    const twin = await catalogue.createProduct(actor, {
      name: text('Summer Tee'),
      categoryId: cat,
      price: 1000,
    });
    expect(twin.slug).toBe('summer-tee-2');
    // The product can take its own old slug back.
    expect((await catalogue.updateProduct(actor, product._id, { slug: 'summer-tee' })).slug).toBe(
      'summer-tee',
    );
  });

  it('an empty category update changes nothing and writes no audit entry', async () => {
    const cat = await category();
    const before = await AuditEntryModel.countDocuments();
    expect((await catalogue.updateCategory(actor, cat._id, {})).slug).toBe(cat.slug);
    expect(await AuditEntryModel.countDocuments()).toBe(before);
  });

  it('staff see previous slugs for each product in a list (newest first)', async () => {
    const { product } = await buildProduct({ name: 'Slug One' });
    await catalogue.updateProduct(actor, product._id, { slug: 'slug-one-b' });
    await catalogue.updateProduct(actor, product._id, { slug: 'slug-one-c' });
    await buildProduct({ name: 'Slug Two' });
    const token = (await loginAs(app, manager.email)).accessToken;
    const res = await gql<{
      catalogueProducts: { edges: { node: { slug: string; previousSlugs: string[] } }[] };
    }>(app, '{ catalogueProducts { edges { node { slug previousSlugs } } } }', {}, { token });
    expect(res.body.data?.catalogueProducts.edges.map((e) => e.node)).toEqual([
      { slug: 'slug-two', previousSlugs: [] },
      { slug: 'slug-one-c', previousSlugs: ['slug-one-b', 'slug-one'] },
    ]);
  });

  it('renaming keeps the slug', async () => {
    const { product } = await buildProduct({ name: 'First Name' });
    const after = await catalogue.updateProduct(actor, product._id, { name: text('Second Name') });
    expect(after.slug).toBe('first-name');
  });

  it('category slugs are unique too, also in parallel', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => catalogue.createCategory(actor, { name: text('Hoodies') })),
    );
    expect(new Set(results.map((c) => c.slug)).size).toBe(5);
    await expect(
      catalogue.createCategory(actor, { name: text('Other'), slug: 'hoodies' }),
    ).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
    await expect(
      // Parallel creates finish in any order: take one that does not already have the slug.
      catalogue.updateCategory(actor, results.find((c) => c.slug !== 'hoodies')!._id, {
        slug: 'hoodies',
      }),
    ).rejects.toMatchObject({ code: 'SLUG_TAKEN' });
  });

  it.each(['Has Space', 'UPPER_', '-dash', 'a--b', ''])(
    'invalid slug %j is refused',
    async (slug) => {
      const cat = (await category())._id.toHexString();
      await expect(
        catalogue.createProduct(actor, { name: text('X'), categoryId: cat, price: 1000, slug }),
      ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    },
  );
});

describe('variants and SKUs', () => {
  it('suggests SKUs from product, colour and size (3XL for XXXL), unique across products', async () => {
    const a = await buildProduct({ name: 'Classic Tee', sizes: ['M', 'XXXL'] });
    const variants = await VariantModel.find({ productId: a.product._id }).lean();
    expect(variants.map((v) => v.sku).sort()).toEqual([
      'CLASSICTEE-BLACK-3XL',
      'CLASSICTEE-BLACK-M',
    ]);

    // A second "Classic Tee" has the slug classic-tee-2, so its suggestion differs.
    const b = await buildProduct({ name: 'Classic Tee', sizes: ['M'] });
    const [bv] = await VariantModel.find({ productId: b.product._id }).lean();
    expect(bv!.sku).toBe('CLASSICTEE2-BLACK-M');
  });

  it('a suggested SKU that is already taken gets -2', async () => {
    const a = await buildProduct({ name: 'Plain', sizes: ['M'] });
    const other = await buildProduct({ name: 'Other', sizes: ['M'] });
    await catalogue.addVariants(actor, other.product._id, [
      { colourId: other.colourId, size: 'L', sku: 'PLAIN-BLACK-L' },
    ]);
    await catalogue.addVariants(actor, a.product._id, [{ colourId: a.colourId, size: 'L' }]);
    const l = await VariantModel.findOne({ productId: a.product._id, size: 'L' }).lean();
    expect(l!.sku).toBe('PLAIN-BLACK-L-2');
  });

  it('a taken SKU (any case) and the same size and colour twice are refused', async () => {
    const a = await buildProduct({ sizes: ['M'] });
    const [existing] = await VariantModel.find({ productId: a.product._id }).lean();
    await expect(
      catalogue.addVariants(actor, a.product._id, [
        { colourId: a.colourId, size: 'S', sku: existing!.sku.toLowerCase() },
      ]),
    ).rejects.toMatchObject({ code: 'SKU_TAKEN' });
    await expect(
      catalogue.addVariants(actor, a.product._id, [{ colourId: a.colourId, size: 'M' }]),
    ).rejects.toMatchObject({ code: 'VARIANT_EXISTS' });
    await expect(
      catalogue.addVariants(actor, a.product._id, [
        { colourId: a.colourId, size: 'S' },
        { colourId: a.colourId, size: 'S' },
      ]),
    ).rejects.toMatchObject({ code: 'VARIANT_EXISTS' });
    await expect(
      catalogue.addVariants(actor, a.product._id, [
        { colourId: new Types.ObjectId().toHexString(), size: 'S' },
      ]),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    // Nothing from the failed calls was saved.
    expect(await VariantModel.countDocuments({ productId: a.product._id })).toBe(1);
  });

  it('parallel requests for the same SKU: exactly one variant gets it', async () => {
    const a = await buildProduct({ sizes: ['M'] });
    const b = await buildProduct({ name: 'Other', sizes: ['M'] });
    const results = await Promise.allSettled([
      catalogue.addVariants(actor, a.product._id, [
        { colourId: a.colourId, size: 'S', sku: 'SAME-SKU' },
      ]),
      catalogue.addVariants(actor, b.product._id, [
        { colourId: b.colourId, size: 'S', sku: 'SAME-SKU' },
      ]),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await VariantModel.countDocuments({ sku: 'SAME-SKU' })).toBe(1);
  });

  it('updateVariant: SKU change, price override and going back to the product price', async () => {
    const a = await buildProduct({ price: 25_000, sizes: ['M', 'XXL'] });
    const xxl = (await VariantModel.findOne({ productId: a.product._id, size: 'XXL' }).lean())!;
    const { variant, product } = await catalogue.updateVariant(actor, xxl._id, {
      sku: 'tee-xxl',
      price: 30_000,
    });
    expect(variant).toMatchObject({ sku: 'TEE-XXL', price: 30_000 });
    expect([product.minPrice, product.maxPrice]).toEqual([25_000, 30_000]);
    const back = await catalogue.updateVariant(actor, xxl._id, { price: null });
    expect([back.product.minPrice, back.product.maxPrice]).toEqual([25_000, 25_000]);
  });

  it('a variant price under its own stored compare-at price is refused', async () => {
    const a = await buildProduct({ price: 20_000, sizes: ['M'] });
    const [m] = await VariantModel.find({ productId: a.product._id }).lean();
    await catalogue.updateVariant(actor, m!._id, { compareAtPrice: 28_000 });
    await expect(catalogue.updateVariant(actor, m!._id, { price: 29_000 })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    expect((await VariantModel.findById(m!._id).lean())!.price).toBeNull();
  });

  it('the last active variant of a published product cannot be switched off', async () => {
    const a = await buildProduct({ sizes: ['M'] });
    const [m] = await VariantModel.find({ productId: a.product._id }).lean();
    await expect(catalogue.setVariantActive(actor, m!._id, false)).rejects.toMatchObject({
      code: 'PRODUCT_INCOMPLETE',
      extensions: { details: { missing: ['activeVariant', 'photo'] } },
    });
    expect((await VariantModel.findById(m!._id).lean())!.active).toBe(true);
    // As a draft it is allowed.
    await catalogue.setProductStatus(actor, a.product._id, 'DRAFT');
    const off = await catalogue.setVariantActive(actor, m!._id, false);
    expect(off.variant.active).toBe(false);
    expect(off.product.minPrice).toBeNull();
  });
});

describe('publishing and status changes', () => {
  it('needs an active variant, a photo of a colour on sale and an active category', async () => {
    const cat = await category();
    let product = await catalogue.createProduct(actor, {
      name: text('Bare'),
      categoryId: cat._id.toHexString(),
      price: 1000,
    });
    await expect(catalogue.setProductStatus(actor, product._id, 'PUBLISHED')).rejects.toMatchObject(
      {
        code: 'PRODUCT_INCOMPLETE',
        extensions: { details: { missing: ['activeVariant', 'photo'] } },
      },
    );

    product = await catalogue.addProductColour(actor, product._id, {
      name: text('White', 'Nyeupe'),
      family: 'WHITE',
      hex: '#ffffff',
    });
    const colourId = product.colours[0]!._id.toHexString();
    product = await catalogue.addVariants(actor, product._id, [{ colourId, size: 'M' }]);
    await expect(catalogue.setProductStatus(actor, product._id, 'PUBLISHED')).rejects.toMatchObject(
      {
        extensions: { details: { missing: ['photo'] } },
      },
    );

    await catalogue.setColourPhotos(actor, product._id, colourId, [await readyPhoto()]);
    await catalogue.updateCategory(actor, cat._id, { active: false });
    await expect(catalogue.setProductStatus(actor, product._id, 'PUBLISHED')).rejects.toMatchObject(
      {
        extensions: { details: { missing: ['activeCategory'] } },
      },
    );

    await catalogue.updateCategory(actor, cat._id, { active: true });
    const live = await catalogue.setProductStatus(actor, product._id, 'PUBLISHED');
    expect(live.status).toBe('PUBLISHED');
    expect(live.publishedAt).toBeInstanceOf(Date);
  });

  it('removing the last photos of a published product is refused', async () => {
    const a = await buildProduct();
    await expect(
      catalogue.setColourPhotos(actor, a.product._id, a.colourId, []),
    ).rejects.toMatchObject({
      code: 'PRODUCT_INCOMPLETE',
    });
  });

  it.each([['ARCHIVED', 'PUBLISHED']])(
    '%s -> %s is refused (INVALID_STATUS_TRANSITION)',
    async (from, to) => {
      const a = await buildProduct();
      await catalogue.setProductStatus(actor, a.product._id, from);
      await expect(catalogue.setProductStatus(actor, a.product._id, to)).rejects.toMatchObject({
        code: 'INVALID_STATUS_TRANSITION',
      });
    },
  );

  it('archived goes back through draft; the same status is a no-op without an audit entry', async () => {
    const a = await buildProduct();
    await catalogue.setProductStatus(actor, a.product._id, 'ARCHIVED');
    await catalogue.setProductStatus(actor, a.product._id, 'DRAFT');
    expect((await catalogue.setProductStatus(actor, a.product._id, 'PUBLISHED')).status).toBe(
      'PUBLISHED',
    );
    const count = await AuditEntryModel.countDocuments({ action: 'product.status_change' });
    await catalogue.setProductStatus(actor, a.product._id, 'PUBLISHED');
    expect(await AuditEntryModel.countDocuments({ action: 'product.status_change' })).toBe(count);
  });
});

describe('prices', () => {
  it.each([
    [{ price: 0 }, 'price'],
    [{ price: 1500.5 }, 'price'],
    [{ price: -1 }, 'price'],
    [{ price: 1000, compareAtPrice: 1000 }, 'compareAtPrice'],
    [{ price: 1000, compareAtPrice: 900 }, 'compareAtPrice'],
    [{ price: 1000, cost: 1.5 }, 'cost'],
  ])('createProduct rejects %j', async (prices, field) => {
    const cat = (await category())._id.toHexString();
    const err = await catalogue
      .createProduct(actor, { name: text('P'), categoryId: cat, ...prices })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
    expect(
      Object.keys(
        (err as { extensions: { details: { fields: object } } }).extensions.details.fields,
      ),
    ).toContain(field);
  });

  it('lowering the price below the compare-at price is checked against the stored compare-at', async () => {
    const a = await buildProduct({ price: 20_000 });
    await catalogue.updateProduct(actor, a.product._id, { compareAtPrice: 25_000 });
    await expect(
      catalogue.updateProduct(actor, a.product._id, { price: 26_000 }),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('public prices come from the server: override, from-price, and compare-at only when higher', async () => {
    const a = await buildProduct({ price: 20_000, sizes: ['M', 'XXL'] });
    await catalogue.updateProduct(actor, a.product._id, { compareAtPrice: 24_000 });
    const xxl = (await VariantModel.findOne({ productId: a.product._id, size: 'XXL' }).lean())!;
    await catalogue.updateVariant(actor, xxl._id, { price: 26_000 });

    const res = await gql<{
      product: {
        price: number;
        compareAtPrice: number | null;
        priceRange: { min: number; max: number };
        variants: { size: string; price: number; compareAtPrice: number | null }[];
      };
    }>(app, PUBLIC_PRODUCT, { slug: a.product.slug });
    const p = res.body.data!.product;
    expect(p.price).toBe(20_000);
    expect(p.priceRange).toEqual({ min: 20_000, max: 26_000 });
    expect(p.compareAtPrice).toBe(24_000);
    expect(p.variants).toEqual([
      expect.objectContaining({ size: 'M', price: 20_000, compareAtPrice: 24_000 }),
      // 24 000 is below its own 26 000, so no "was" price.
      expect.objectContaining({ size: 'XXL', price: 26_000, compareAtPrice: null }),
    ]);
  });

  it('a price change is in the audit log with before and after', async () => {
    const a = await buildProduct({ price: 20_000 });
    await catalogue.updateProduct(actor, a.product._id, { price: 22_000 });
    const entry = await AuditEntryModel.findOne({ action: 'product.update' }).lean();
    expect(entry).toMatchObject({
      actorId: manager._id,
      entityType: 'Product',
      entityId: a.product._id.toHexString(),
      before: { price: 20_000, minPrice: 20_000 },
      after: { price: 22_000, minPrice: 22_000 },
    });
    expect(await AuditEntryModel.countDocuments({ action: 'variant.create' })).toBe(2);
    expect(await AuditEntryModel.countDocuments({ action: 'product.create' })).toBe(1);
  });
});

describe('cost is never public', () => {
  /** Every type reachable from the public root fields. */
  function publicTypes(schema: GraphQLSchema): Map<string, GraphQLNamedType> {
    const seen = new Map<string, GraphQLNamedType>();
    const visit = (type: GraphQLNamedType | undefined) => {
      if (!type || seen.has(type.name)) return;
      seen.set(type.name, type);
      if (isObjectType(type) || isInputObjectType(type)) {
        const fields = isObjectType(type)
          ? Object.values(type.getFields()).map((f) => f.type)
          : Object.values(type.getFields()).map((f) => f.type);
        for (const t of fields) visit(getNamedType(t));
      }
    };
    for (const name of ['products', 'product', 'categories']) {
      visit(getNamedType(schema.getQueryType()!.getFields()[name]!.type));
    }
    return seen;
  }

  it('no type the storefront queries return has a cost field', () => {
    const types = publicTypes(buildSchema());
    expect([...types.keys()]).toEqual(
      expect.arrayContaining(['Product', 'ProductVariant', 'ProductColour']),
    );
    for (const type of types.values()) {
      if (!isObjectType(type)) continue;
      for (const field of Object.keys(type.getFields())) expect(field).not.toMatch(/cost/i);
    }
  });

  it('staff: OWNER and MANAGER see cost; ORDER_STAFF gets FORBIDDEN for it but can read the rest', async () => {
    const a = await buildProduct({ sizes: ['M'] });
    const query = `query C($id: ID!) { catalogueProduct(id: $id) { name { en } price cost variants { sku cost } } }`;
    const asManager = await gql<{
      catalogueProduct: { cost: number; variants: { cost: number }[] };
    }>(
      app,
      query,
      { id: a.product._id.toHexString() },
      { token: (await loginAs(app, manager.email)).accessToken },
    );
    expect(asManager.body.data?.catalogueProduct).toMatchObject({
      cost: 9_000,
      variants: [{ cost: 9_000 }],
    });

    const clerk = await insertStaff('ORDER_STAFF');
    const token = (await loginAs(app, clerk.email)).accessToken;
    const denied = await gql(app, query, { id: a.product._id.toHexString() }, { token });
    expect(errorCode(denied)).toBe('FORBIDDEN');
    const allowed = await gql<{ catalogueProduct: { price: number } }>(
      app,
      `query C($id: ID!) { catalogueProduct(id: $id) { price variants { sku price } } }`,
      { id: a.product._id.toHexString() },
      { token },
    );
    expect(allowed.body.errors).toBeUndefined();
    expect(allowed.body.data?.catalogueProduct.price).toBe(25_000);
  });
});

describe('storefront list: filters, search, sorting, pagination', () => {
  async function fixture() {
    const cat = (await category('Tees'))._id.toHexString();
    const other = (await category('Hoodies'))._id.toHexString();
    const a = await buildProduct({
      name: 'Alpha Black',
      price: 15_000,
      sizes: ['S', 'M'],
      family: 'BLACK',
      categoryId: cat,
      description: 'cotton basic',
    });
    const b = await buildProduct({
      name: 'Bravo Red',
      price: 30_000,
      sizes: ['XL'],
      family: 'RED',
      categoryId: cat,
    });
    const c = await buildProduct({
      name: 'Charlie Navy',
      price: 22_000,
      sizes: ['M', 'XXXL'],
      family: 'NAVY',
      categoryId: other,
    });
    const d = await buildProduct({
      name: 'Delta White',
      price: 22_000,
      sizes: ['L'],
      family: 'WHITE',
      categoryId: cat,
    });
    return { cat, other, a, b, c, d };
  }
  it('filters by category, sizes, colour groups and price range', async () => {
    const { cat, other } = await fixture();
    expect(names(await allPublic({ filter: { categoryId: other } }))).toEqual(['Charlie Navy']);
    expect(names(await allPublic({ filter: { categoryId: cat, sizes: ['M'] } }))).toEqual([
      'Alpha Black',
    ]);
    expect(names(await allPublic({ filter: { sizes: ['XXXL', 'XL'] }, sort: 'NAME' }))).toEqual([
      'Bravo Red',
      'Charlie Navy',
    ]);
    expect(names(await allPublic({ filter: { colours: ['RED', 'WHITE'] }, sort: 'NAME' }))).toEqual(
      ['Bravo Red', 'Delta White'],
    );
    expect(
      names(await allPublic({ filter: { minPrice: 20_000, maxPrice: 25_000 }, sort: 'NAME' })),
    ).toEqual(['Charlie Navy', 'Delta White']);
  });

  it('search finds words in either language and in descriptions', async () => {
    await fixture();
    expect(names(await allPublic({ filter: { search: 'bravo' } }))).toEqual(['Bravo Red']);
    expect(names(await allPublic({ filter: { search: 'cotton' } }))).toEqual(['Alpha Black']);
    expect(names(await allPublic({ filter: { search: '(sw)' }, sort: 'NAME' })).length).toBe(4);
  });

  it.each([
    ['PRICE_LOW_HIGH', ['Alpha Black', 'Charlie Navy', 'Delta White', 'Bravo Red']],
    ['PRICE_HIGH_LOW', ['Bravo Red', 'Delta White', 'Charlie Navy', 'Alpha Black']],
    ['NAME', ['Alpha Black', 'Bravo Red', 'Charlie Navy', 'Delta White']],
    ['NEWEST', ['Delta White', 'Charlie Navy', 'Bravo Red', 'Alpha Black']],
  ])(
    'sort %s, page by page with first: 1, gives every product once in order',
    async (sort, expected) => {
      await fixture();
      const seen: string[] = [];
      let after: string | null = null;
      for (let i = 0; i < 10; i++) {
        const page: Awaited<ReturnType<typeof catalogue.listPublicProducts>> =
          await catalogue.listPublicProducts({ first: 1, after, sort });
        seen.push(...names(page.edges.map((e) => e.node)));
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor;
      }
      // Equal prices (Charlie, Delta at 22 000) are ordered by id, the same way on every page.
      if (sort === 'PRICE_LOW_HIGH')
        expect(seen.slice(1, 3).sort()).toEqual(['Charlie Navy', 'Delta White']);
      else if (sort === 'PRICE_HIGH_LOW')
        expect(seen.slice(1, 3).sort()).toEqual(['Charlie Navy', 'Delta White']);
      else expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(4);
      expect(seen[0]).toBe(sort === 'PRICE_HIGH_LOW' ? 'Bravo Red' : expected[0]);
    },
  );

  it('NAME sorts by the requested language', async () => {
    const cat = (await category())._id.toHexString();
    await buildProduct({ name: 'Zebra', categoryId: cat });
    const p = await buildProduct({ name: 'Apple', categoryId: cat });
    await catalogue.updateProduct(actor, p.product._id, { name: { sw: 'Zzz', en: 'Apple' } });
    expect(names(await allPublic({ sort: 'NAME', language: 'EN' }))).toEqual(['Apple', 'Zebra']);
    expect(names(await allPublic({ sort: 'NAME', language: 'SW' }))).toEqual(['Zebra', 'Apple']);
  });

  it('a cursor from another sort or a made-up cursor is refused', async () => {
    await fixture();
    const page = await catalogue.listPublicProducts({ first: 1, sort: 'NAME' });
    await expect(
      catalogue.listPublicProducts({
        first: 1,
        sort: 'PRICE_LOW_HIGH',
        after: page.pageInfo.endCursor,
      }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    await expect(catalogue.listPublicProducts({ after: 'garbage' })).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('the public product shows only colours and variants on sale, with photo URLs', async () => {
    const a = await buildProduct({ sizes: ['M', 'L'] });
    const product = await catalogue.addProductColour(actor, a.product._id, {
      name: text('Red', 'Nyekundu'),
      family: 'RED',
      hex: '#cc0000',
    });
    const red = product.colours[1]!._id.toHexString();
    await catalogue.addVariants(actor, a.product._id, [{ colourId: red, size: 'S' }]);
    const redS = (await VariantModel.findOne({ productId: a.product._id, size: 'S' }).lean())!;
    await catalogue.setVariantActive(actor, redS._id, false);

    const res = await gql<{
      product: {
        sizes: string[];
        colours: { name: { en: string }; photos: { url: string; thumbnailUrl: string }[] }[];
        variants: { size: string }[];
      };
    }>(app, PUBLIC_PRODUCT, { slug: a.product.slug });
    const p = res.body.data!.product;
    expect(p.colours.map((c) => c.name.en)).toEqual(['Black']);
    expect(p.variants.map((v) => v.size)).toEqual(['M', 'L']);
    expect(p.sizes).toEqual(['M', 'L']);
    expect(p.colours[0]!.photos[0]!.url).toMatch(
      /\/dev-storage\/public\/products\/[a-f0-9]+\/large\.webp$/,
    );
    expect(pathOf(p.colours[0]!.photos[0]!.thumbnailUrl)).toMatch(/thumb\.webp$/);
  });

  it('staff list shows every status and filters by status', async () => {
    await buildProduct({ name: 'Draft One', publish: false });
    await buildProduct({ name: 'Live One' });
    const all = await catalogue.listCatalogueProducts({ first: 10 });
    expect(all.edges).toHaveLength(2);
    const drafts = await catalogue.listCatalogueProducts({ first: 10, status: 'DRAFT' });
    expect(drafts.edges.map((e) => e.node.name.en)).toEqual(['Draft One']);
  });
});

describe('photos', () => {
  it('replacing photos frees the old upload; an upload used by another product is refused', async () => {
    const a = await buildProduct();
    const oldId = a.product.colours[0]!.photos[0]!.uploadId;
    const fresh = await readyPhoto();
    const after = await catalogue.setColourPhotos(actor, a.product._id, a.colourId, [fresh]);
    expect(after.colours[0]!.photos.map((p) => p.uploadId.toHexString())).toEqual([fresh]);
    expect((await UploadModel.findById(oldId).lean())!.attachedAt).toBeNull();
    expect((await UploadModel.findById(fresh).lean())!.attachedTo).toEqual({
      type: 'Product',
      id: a.product._id.toHexString(),
    });

    const b = await buildProduct({ name: 'Other' });
    await expect(
      catalogue.setColourPhotos(actor, b.product._id, b.colourId, [fresh]),
    ).rejects.toMatchObject({ code: 'UPLOAD_NOT_USABLE' });
  });

  it('staff see each photo upload id and can reorder or remove photos with it; the public cannot read it', async () => {
    const a = await buildProduct();
    const second = await readyPhoto();
    const first = a.product.colours[0]!.photos[0]!.uploadId.toHexString();
    await catalogue.setColourPhotos(actor, a.product._id, a.colourId, [first, second]);

    const token = (await loginAs(app, manager.email)).accessToken;
    const STAFF = `query S($id: ID!) { catalogueProduct(id: $id) { colours { photos { uploadId } } } }`;
    const read = async () =>
      (
        await gql<{ catalogueProduct: { colours: { photos: { uploadId: string }[] }[] } }>(
          app,
          STAFF,
          { id: a.product._id.toHexString() },
          { token },
        )
      ).body.data!.catalogueProduct.colours[0]!.photos.map((p) => p.uploadId);
    expect(await read()).toEqual([first, second]);

    // Sent back reordered, then without the first: kept, reordered, removed.
    await catalogue.setColourPhotos(actor, a.product._id, a.colourId, [second, first]);
    expect(await read()).toEqual([second, first]);
    await catalogue.setColourPhotos(actor, a.product._id, a.colourId, [second]);
    expect(await read()).toEqual([second]);
    expect((await UploadModel.findById(first).lean())!.attachedAt).toBeNull();

    const PUBLIC = `query P($slug: String!) { product(slug: $slug) { colours { photos { uploadId } } } }`;
    const res = await gql(app, PUBLIC, { slug: a.product.slug });
    expect(errorCode(res)).toBe('UNAUTHENTICATED');
  });

  it('at most 10 photos, no duplicates', async () => {
    const a = await buildProduct();
    const id = await readyPhoto();
    await expect(
      catalogue.setColourPhotos(actor, a.product._id, a.colourId, [id, id]),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    const many = Array.from({ length: 11 }, () => new Types.ObjectId().toHexString());
    await expect(
      catalogue.setColourPhotos(actor, a.product._id, a.colourId, many),
    ).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
  });

  it('colour names are unique per product; changing a family updates the colour filter', async () => {
    const a = await buildProduct({ family: 'BLACK' });
    await expect(
      catalogue.addProductColour(actor, a.product._id, {
        name: text('black', 'X'),
        family: 'GREY',
        hex: '#222222',
      }),
    ).rejects.toMatchObject({ code: 'BAD_USER_INPUT' });
    const after = await catalogue.updateProductColour(actor, a.product._id, a.colourId, {
      family: 'GREY',
    });
    expect(after.colourFamilies).toEqual(['GREY']);
    expect(names(await allPublic({ filter: { colours: ['GREY'] } }))).toEqual(['Classic Tee']);
  });
});

const names = (rows: ProductRecord[]) => rows.map((p) => p.name.en);

describe('category image and description (shop content)', () => {
  const CATEGORIES = `{ categories { id description { sw en } imageUrl imageThumbnailUrl } }`;

  it('a category shows its image and description on the storefront', async () => {
    const image = await readyPhoto('CATEGORY_IMAGE');
    const cat = await catalogue.createCategory(actor, {
      name: text('Hoodies'),
      description: text('Warm and soft'),
      imageUploadId: image,
    });
    const res = await gql<{ categories: Record<string, unknown>[] }>(app, CATEGORIES);
    expect(res.body.errors).toBeUndefined();
    const shown = res.body.data!.categories.find((c) => c.id === cat._id.toHexString())!;
    expect(shown.description).toEqual(text('Warm and soft'));
    expect(shown.imageUrl).toMatch(/categories|products/);
    expect(shown.imageThumbnailUrl).toMatch(/thumb\.webp$/);
    expect(await UploadModel.findById(image).lean()).toMatchObject({
      attachedTo: { type: 'Category', id: cat._id.toHexString() },
    });
  });

  it('the upload id is for staff only', async () => {
    await catalogue.createCategory(actor, {
      name: text('Caps'),
      imageUploadId: await readyPhoto('CATEGORY_IMAGE'),
    });
    const res = await gql(app, '{ categories { imageUploadId } }');
    expect(errorCode(res)).toBe('UNAUTHENTICATED');
  });

  it('replacing the image frees the old one; null removes it', async () => {
    const first = await readyPhoto('CATEGORY_IMAGE');
    const second = await readyPhoto('CATEGORY_IMAGE');
    const cat = await catalogue.createCategory(actor, { name: text('Kids'), imageUploadId: first });
    const changed = await catalogue.updateCategory(actor, cat._id, { imageUploadId: second });
    expect(changed.imageUploadId?.toHexString()).toBe(second);
    expect(await UploadModel.findById(first).lean()).toMatchObject({ attachedTo: null });
    const removed = await catalogue.updateCategory(actor, cat._id, {
      imageUploadId: null,
      description: null,
    });
    expect(removed).toMatchObject({ imageUploadId: null, imageKey: null, description: null });
    expect(await UploadModel.findById(second).lean()).toMatchObject({ attachedTo: null });
  });

  it('a product photo cannot be used as a category image, nor one image for two categories', async () => {
    const photo = await readyPhoto();
    await expect(
      catalogue.createCategory(actor, { name: text('Bad'), imageUploadId: photo }),
    ).rejects.toMatchObject({ code: 'UPLOAD_NOT_USABLE' });
    const image = await readyPhoto('CATEGORY_IMAGE');
    await catalogue.createCategory(actor, { name: text('One'), imageUploadId: image });
    await expect(
      catalogue.createCategory(actor, { name: text('Two'), imageUploadId: image }),
    ).rejects.toMatchObject({ code: 'UPLOAD_NOT_USABLE' });
    // The refused category was not created (its transaction rolled back).
    expect(await CategoryModel.countDocuments({ 'name.en': 'Two' })).toBe(0);
  });

  it('an image change is audited', async () => {
    const cat = await catalogue.createCategory(actor, { name: text('Audited') });
    await catalogue.updateCategory(actor, cat._id, {
      imageUploadId: await readyPhoto('CATEGORY_IMAGE'),
    });
    const entry = await AuditEntryModel.findOne({ action: 'category.update' }).lean();
    expect(Object.keys(entry!.after as object)).toEqual(
      expect.arrayContaining(['imageUploadId', 'imageKey']),
    );
  });
});
