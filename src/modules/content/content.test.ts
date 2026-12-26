import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../http/app.js';
import { AuditEntryModel } from '../audit/model.js';
import { CategoryModel } from '../catalogue/model.js';
import * as catalogue from '../catalogue/service.js';
import { StaffModel, type StaffRecord } from '../staff/model.js';
import { UploadModel } from '../uploads/model.js';
import { BannerModel, HomeSectionModel, InfoPageModel, MAX_BANNERS } from './model.js';
import * as content from './service.js';
import { connectTestDb, disconnectTestDb, resetRateLimits } from '../../../test/helpers/db.js';
import { errorCode, fieldsOf, gql } from '../../../test/helpers/graphql.js';
import { actorOf, insertStaff, loginAs } from '../../../test/helpers/auth.js';
import { buildProduct, readyPhoto, text } from '../../../test/helpers/catalogue.js';

const app = createApp();
let manager: StaffRecord;
let actor: ReturnType<typeof actorOf>;

beforeAll(connectTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  for (const name of [
    'categories',
    'products',
    'product_slugs',
    'variants',
    'uploads',
    'banners',
    'home_sections',
    'info_pages',
  ]) {
    await CategoryModel.db.collection(name).deleteMany({});
  }
  await StaffModel.deleteMany({});
  await AuditEntryModel.collection.deleteMany({});
  await resetRateLimits();
  manager = await insertStaff('MANAGER');
  actor = actorOf(manager);
});

const HOUR = 60 * 60 * 1000;
const newBanner = async (extra: Record<string, unknown> = {}) =>
  content.createBanner(actor, {
    title: text('Big sale'),
    imageUploadId: await readyPhoto('BANNER_IMAGE'),
    ...extra,
  });
const refusedFields = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e);
  expect(err).toMatchObject({ code: 'BAD_USER_INPUT' });
  return Object.keys(fieldsOf(err));
};
const attachedTo = async (id: string) =>
  (await UploadModel.findById(id).lean())?.attachedTo ?? null;

describe('home banners', () => {
  it('a banner is on the storefront with its images and text; staff fields are not public', async () => {
    const mobile = await readyPhoto('BANNER_IMAGE');
    const b = await newBanner({
      text: text('Up to 30% off'),
      buttonLabel: text('Shop now', 'Nunua sasa'),
      link: '/products?sort=new',
      mobileImageUploadId: mobile,
    });
    const res = await gql<{ homeBanners: Record<string, unknown>[] }>(
      app,
      '{ homeBanners { id title { sw en } text { en } buttonLabel { sw } link imageUrl imageThumbnailUrl mobileImageUrl } }',
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data!.homeBanners).toEqual([
      expect.objectContaining({
        id: b._id.toHexString(),
        link: '/products?sort=new',
        buttonLabel: { sw: 'Nunua sasa' },
        imageUrl: expect.stringMatching(/large\.webp$/) as unknown,
        mobileImageUrl: expect.stringMatching(/large\.webp$/) as unknown,
      }),
    ]);
    expect(errorCode(await gql(app, '{ homeBanners { active } }'))).toBe('UNAUTHENTICATED');
    expect(await attachedTo(mobile)).toEqual({ type: 'Banner', id: b._id.toHexString() });
    expect(await AuditEntryModel.countDocuments({ action: 'banner.create' })).toBe(1);
  });

  it('only switched-on banners inside their dates are shown, in order', async () => {
    const now = Date.now();
    await newBanner({ title: text('Second'), sortOrder: 2 });
    await newBanner({ title: text('First'), sortOrder: 1 });
    await newBanner({ title: text('Off'), active: false });
    await newBanner({ title: text('Later'), startsAt: new Date(now + HOUR) });
    await newBanner({ title: text('Over'), endsAt: new Date(now - HOUR) });
    await newBanner({
      title: text('Now'),
      sortOrder: 3,
      startsAt: new Date(now - HOUR),
      endsAt: new Date(now + HOUR),
    });
    expect((await content.homeBanners()).map((b) => b.title.en)).toEqual([
      'First',
      'Second',
      'Now',
    ]);
    const all = await content.listBanners();
    expect(all).toHaveLength(6);
    expect(all.filter((b) => content.bannerShowing(b)).map((b) => b.title.en)).toEqual([
      'First',
      'Second',
      'Now',
    ]);
  });

  it('refuses a button without a link, an end before the start and unsafe links', async () => {
    expect(await refusedFields(newBanner({ buttonLabel: text('Go') }))).toEqual(['link']);
    expect(
      await refusedFields(
        newBanner({ startsAt: new Date(Date.now() + HOUR), endsAt: new Date(Date.now()) }),
      ),
    ).toEqual(['endsAt']);
    for (const link of [
      '//evil.example',
      '/\\evil.example',
      'javascript:alert(1)',
      'http://shop.example',
      'products',
    ]) {
      expect(await refusedFields(newBanner({ link })), link).toEqual(['link']);
    }
    for (const link of [
      '/',
      '/products/classic-tee',
      '/l/AB12?x=1',
      'https://wa.me/255712345678',
    ]) {
      await expect(newBanner({ link }), link).resolves.toMatchObject({ link });
    }
  });

  it('a partial change is checked with what is saved (a button needs the saved link)', async () => {
    const b = await newBanner();
    expect(
      await refusedFields(content.updateBanner(actor, b._id, { buttonLabel: text('Go') })),
    ).toEqual(['link']);
    const later = new Date(Date.now() + HOUR);
    await content.updateBanner(actor, b._id, { endsAt: later });
    expect(
      await refusedFields(
        content.updateBanner(actor, b._id, { startsAt: new Date(later.getTime() + HOUR) }),
      ),
    ).toEqual(['endsAt']);
  });

  it('only BANNER_IMAGE uploads, each used once', async () => {
    await expect(newBanner({ imageUploadId: await readyPhoto() })).rejects.toMatchObject({
      code: 'UPLOAD_NOT_USABLE',
    });
    const image = await readyPhoto('BANNER_IMAGE');
    await newBanner({ imageUploadId: image });
    await expect(newBanner({ imageUploadId: image })).rejects.toMatchObject({
      code: 'UPLOAD_NOT_USABLE',
    });
    expect(await BannerModel.countDocuments()).toBe(1);
  });

  it('review fix: one upload cannot be both the wide and the phone image', async () => {
    const image = await readyPhoto('BANNER_IMAGE');
    expect(
      await refusedFields(newBanner({ imageUploadId: image, mobileImageUploadId: image })),
    ).toEqual(['mobileImageUploadId']);
    // Also when only one side changes: the other is compared as saved.
    const b = await newBanner();
    expect(
      await refusedFields(
        content.updateBanner(actor, b._id, { mobileImageUploadId: b.imageUploadId.toHexString() }),
      ),
    ).toEqual(['mobileImageUploadId']);
    const phone = await readyPhoto('BANNER_IMAGE');
    await content.updateBanner(actor, b._id, { mobileImageUploadId: phone });
    expect(
      await refusedFields(content.updateBanner(actor, b._id, { imageUploadId: phone })),
    ).toEqual(['mobileImageUploadId']);
  });

  it('replacing an image frees the old one; deleting frees both; both are audited', async () => {
    const b = await newBanner({ mobileImageUploadId: await readyPhoto('BANNER_IMAGE') });
    const oldWide = b.imageUploadId.toHexString();
    const newWide = await readyPhoto('BANNER_IMAGE');
    const changed = await content.updateBanner(actor, b._id, {
      imageUploadId: newWide,
      mobileImageUploadId: null,
    });
    expect(changed.mobileImageUploadId).toBeNull();
    expect(await attachedTo(oldWide)).toBeNull();
    expect(await attachedTo(b.mobileImageUploadId!.toHexString())).toBeNull();
    expect(await content.deleteBanner(actor, b._id)).toBe(true);
    expect(await attachedTo(newWide)).toBeNull();
    expect(await BannerModel.countDocuments()).toBe(0);
    expect((await AuditEntryModel.find({}).sort({ _id: 1 }).lean()).map((e) => e.action)).toEqual([
      'banner.create',
      'banner.update',
      'banner.delete',
    ]);
    await expect(content.deleteBanner(actor, b._id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it(`at most ${MAX_BANNERS} banners, also when several are added at once`, async () => {
    for (let i = 0; i < MAX_BANNERS - 3; i++) await newBanner();
    const tries = await Promise.allSettled(Array.from({ length: 8 }, () => newBanner()));
    expect(tries.filter((t) => t.status === 'fulfilled')).toHaveLength(3);
    for (const t of tries.filter((t) => t.status === 'rejected')) {
      expect(t.reason, String(t.reason)).toMatchObject({
        code: 'CONTENT_LIMIT_REACHED',
        extensions: { details: { max: MAX_BANNERS } },
      });
    }
    expect(await BannerModel.countDocuments()).toBe(MAX_BANNERS);
  });

  it('staff without MANAGER cannot see or change banners', async () => {
    const staff = await insertStaff('ORDER_STAFF');
    const { accessToken } = await loginAs(app, staff.email);
    const res = await gql(app, '{ contentBanners { id } }', {}, { token: accessToken });
    expect(errorCode(res)).toBe('FORBIDDEN');
  });
});

describe('featured product sections', () => {
  it('the storefront gets only sellable products, in the chosen order; empty sections are left out', async () => {
    const a = await buildProduct(actor, { name: 'Alpha' });
    const b = await buildProduct(actor, { name: 'Bravo' });
    const draft = await buildProduct(actor, { name: 'Draft', publish: false });
    await content.createHomeSection(actor, {
      title: text('New'),
      productIds: [
        b.product._id.toHexString(),
        draft.product._id.toHexString(),
        a.product._id.toHexString(),
      ],
      sortOrder: 1,
    });
    await content.createHomeSection(actor, {
      title: text('Only drafts'),
      productIds: [draft.product._id.toHexString()],
    });
    await content.createHomeSection(actor, {
      title: text('Hidden'),
      productIds: [a.product._id.toHexString()],
      active: false,
    });
    const res = await gql<{
      homeSections: { title: { en: string }; products: { name: { en: string } }[] }[];
    }>(app, '{ homeSections { title { en } products { name { en } } } }');
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data!.homeSections).toEqual([
      { title: { en: 'New' }, products: [{ name: { en: 'Bravo' } }, { name: { en: 'Alpha' } }] },
    ]);
    // A product in an inactive category disappears too.
    await catalogue.updateCategory(actor, b.product.categoryId, { active: false });
    expect((await content.homeSections())[0]!.visibleProducts!.map((p) => p.name.en)).toEqual([
      'Alpha',
    ]);
  });

  it('staff see every section and every chosen product (drafts too)', async () => {
    const draft = await buildProduct(actor, { name: 'Draft', publish: false });
    await content.createHomeSection(actor, {
      title: text('Soon'),
      productIds: [draft.product._id.toHexString()],
      active: false,
    });
    const { accessToken } = await loginAs(app, manager.email);
    const res = await gql<{ contentHomeSections: Record<string, unknown>[] }>(
      app,
      '{ contentHomeSections { title { en } active products { id } chosenProducts { name { en } status } } }',
      {},
      { token: accessToken },
    );
    expect(res.body.errors).toBeUndefined();
    expect(res.body.data!.contentHomeSections).toEqual([
      {
        title: { en: 'Soon' },
        active: false,
        products: [],
        chosenProducts: [{ name: { en: 'Draft' }, status: 'DRAFT' }],
      },
    ]);
  });

  it('refuses unknown products, a product twice and an empty list', async () => {
    const a = await buildProduct(actor);
    const id = a.product._id.toHexString();
    expect(
      await refusedFields(
        content.createHomeSection(actor, {
          title: text('X'),
          productIds: [id, '64b000000000000000000000'],
        }),
      ),
    ).toEqual(['productIds']);
    expect(
      await refusedFields(
        content.createHomeSection(actor, { title: text('X'), productIds: [id, id] }),
      ),
    ).toEqual(['productIds']);
    expect(
      await refusedFields(content.createHomeSection(actor, { title: text('X'), productIds: [] })),
    ).toEqual(['productIds']);
  });

  it('changes and deletes are audited; at most 10 sections', async () => {
    const id = (await buildProduct(actor)).product._id.toHexString();
    const s = await content.createHomeSection(actor, { title: text('A'), productIds: [id] });
    await content.updateHomeSection(actor, s._id, { title: text('B') });
    await content.deleteHomeSection(actor, s._id);
    expect((await AuditEntryModel.find({}).sort({ _id: 1 }).lean()).map((e) => e.action)).toEqual(
      expect.arrayContaining(['home_section.create', 'home_section.update', 'home_section.delete']),
    );
    for (let i = 0; i < 10; i++) {
      await content.createHomeSection(actor, { title: text(`S${i}`), productIds: [id] });
    }
    await expect(
      content.createHomeSection(actor, { title: text('Eleventh'), productIds: [id] }),
    ).rejects.toMatchObject({ code: 'CONTENT_LIMIT_REACHED' });
    expect(await HomeSectionModel.countDocuments()).toBe(10);
  });
});

describe('info pages', () => {
  const page = (extra: Record<string, unknown> = {}) => ({
    title: text('About us', 'Kuhusu sisi'),
    intro: text('A t-shirt shop in Dar es Salaam'),
    sections: [
      { heading: text('Our story'), body: text('We print.\n\nWe deliver.') },
      { body: text('No heading here') },
    ],
    published: false,
    ...extra,
  });

  it('an unpublished page is not on the storefront; publishing shows it', async () => {
    await content.saveInfoPage(actor, 'ABOUT', page());
    const QUERY =
      '{ infoPage(key: ABOUT) { key title { sw } sections { heading { en } body { en } } } }';
    expect((await gql<{ infoPage: unknown }>(app, QUERY)).body.data!.infoPage).toBeNull();
    expect(await content.listInfoPages()).toHaveLength(1);
    await content.saveInfoPage(actor, 'ABOUT', page({ published: true }));
    const res = await gql<{ infoPage: unknown }>(app, QUERY);
    expect(res.body.data!.infoPage).toEqual({
      key: 'ABOUT',
      title: { sw: 'Kuhusu sisi' },
      sections: [
        { heading: { en: 'Our story' }, body: { en: 'We print.\n\nWe deliver.' } },
        { heading: null, body: { en: 'No heading here' } },
      ],
    });
    expect(await InfoPageModel.countDocuments()).toBe(1);
  });

  it('the footer list has the published pages in the fixed order', async () => {
    await content.saveInfoPage(actor, 'TERMS', page({ title: text('Terms'), published: true }));
    await content.saveInfoPage(actor, 'FAQ', page({ title: text('FAQ'), published: true }));
    await content.saveInfoPage(actor, 'RETURNS', page({ title: text('Returns') }));
    expect((await content.publishedInfoPages()).map((p) => p.key)).toEqual(['FAQ', 'TERMS']);
  });

  it('the image: attached, kept when left out, freed when removed', async () => {
    const image = await readyPhoto('PAGE_IMAGE');
    const saved = await content.saveInfoPage(actor, 'SIZE_GUIDE', page({ imageUploadId: image }));
    expect(await attachedTo(image)).toEqual({ type: 'InfoPage', id: saved._id.toHexString() });
    const kept = await content.saveInfoPage(actor, 'SIZE_GUIDE', page({ title: text('Sizes') }));
    expect(kept.imageUploadId?.toHexString()).toBe(image);
    const removed = await content.saveInfoPage(actor, 'SIZE_GUIDE', page({ imageUploadId: null }));
    expect(removed.imageKey).toBeNull();
    expect(await attachedTo(image)).toBeNull();
  });

  it('audited with what changed; saving the same page again writes nothing', async () => {
    await content.saveInfoPage(actor, 'DELIVERY', page());
    await content.saveInfoPage(actor, 'DELIVERY', page());
    await content.saveInfoPage(actor, 'DELIVERY', page({ published: true }));
    const entries = await AuditEntryModel.find({ action: 'info_page.save' })
      .sort({ _id: 1 })
      .lean();
    expect(entries).toHaveLength(2);
    expect(entries[1]!.after).toEqual({ published: true });
  });

  it('parallel first saves of one page make one page', async () => {
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        content.saveInfoPage(actor, 'PRIVACY', page({ title: text(`Privacy ${i}`) })),
      ),
    );
    expect(await InfoPageModel.countDocuments({ key: 'PRIVACY' })).toBe(1);
  });

  it('refuses an unknown page, HTML is kept as plain text, and sections are limited', async () => {
    await expect(content.saveInfoPage(actor, 'HOME', page())).rejects.toMatchObject({
      code: 'BAD_USER_INPUT',
    });
    const html = '<script>alert(1)</script>';
    const saved = await content.saveInfoPage(
      actor,
      'FAQ',
      page({ sections: [{ body: text(html) }] }),
    );
    // Stored as typed: the storefront shows text, never HTML.
    expect(saved.sections[0]!.body.en).toBe(html);
    const tooMany = Array.from({ length: 41 }, () => ({ body: text('x') }));
    expect(
      await refusedFields(content.saveInfoPage(actor, 'FAQ', page({ sections: tooMany }))),
    ).toEqual(['sections']);
  });
});
