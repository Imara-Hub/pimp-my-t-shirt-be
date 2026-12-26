import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { touchLock } from '../../lib/locks.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { zLocalizedText, zObjectId } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit, recordChange, type Actor } from '../audit/service.js';
import { ProductModel, type ProductRecord } from '../catalogue/model.js';
import { publicProductsByIds } from '../catalogue/service.js';
import { UploadPurpose } from '../uploads/rules.js';
import { detachUpload, imageColumns, replaceImage } from '../uploads/service.js';
import {
  BANNER_ENTITY,
  BannerModel,
  HOME_SECTION_ENTITY,
  HomeSectionModel,
  INFO_PAGE_ENTITY,
  INFO_PAGE_KEYS,
  InfoPageModel,
  MAX_BANNERS,
  MAX_HOME_SECTIONS,
  MAX_PAGE_SECTIONS,
  MAX_SECTION_PRODUCTS,
  type BannerRecord,
  type HomeSectionRecord,
  type InfoPageKey,
  type InfoPageRecord,
} from './model.js';

// --- input schemas ----------------------------------------------------------------------------

/**
 * Where a banner's button goes: a storefront path such as "/products/classic-tee" (never "//",
 * which would leave the shop) or an https link.
 */
const zLink = z
  .string()
  .trim()
  .max(300)
  .refine(
    (v) => /^\/(?![/\\])[\w\-./?=&%#~+]*$/.test(v) || /^https:\/\/[^\s/$.?#][^\s]*$/i.test(v),
    { message: 'must be a shop path starting with / or an https:// link' },
  );
const zSortOrder = z.number().int().min(0).max(10_000);
const zDate = z.coerce.date();

const BannerFields = z.object({
  title: zLocalizedText(80),
  text: zLocalizedText(200).nullable().optional(),
  buttonLabel: zLocalizedText(30).nullable().optional(),
  link: zLink.nullable().optional(),
  imageUploadId: zObjectId,
  mobileImageUploadId: zObjectId.nullable().optional(),
  sortOrder: zSortOrder.optional(),
  active: z.boolean().optional(),
  startsAt: zDate.nullable().optional(),
  endsAt: zDate.nullable().optional(),
});
const CreateBannerInput = BannerFields.strict();
const UpdateBannerInput = BannerFields.partial().strict();

const SectionFields = z.object({
  title: zLocalizedText(60),
  productIds: z
    .array(zObjectId)
    .min(1)
    .max(MAX_SECTION_PRODUCTS)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'lists a product twice' }),
  sortOrder: zSortOrder.optional(),
  active: z.boolean().optional(),
});
const CreateSectionInput = SectionFields.strict();
const UpdateSectionInput = SectionFields.partial().strict();

const zInfoPageKey = z.enum(INFO_PAGE_KEYS);
const SaveInfoPageInput = z
  .object({
    title: zLocalizedText(80),
    intro: zLocalizedText(500).nullable().optional(),
    sections: z
      .array(
        z
          .object({
            heading: zLocalizedText(120).nullable().optional(),
            body: zLocalizedText(5000),
          })
          .strict(),
      )
      .max(MAX_PAGE_SECTIONS),
    imageUploadId: zObjectId.nullable().optional(),
    published: z.boolean(),
  })
  .strict();

function badField(field: string, message: string): AppError {
  return new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid input', { fields: { [field]: message } });
}

function tooMany(what: string, max: number): AppError {
  return new AppError(ErrorCode.CONTENT_LIMIT_REACHED, `At most ${max} ${what}`, { max });
}

/** The banner as it would be saved must make sense as a whole (also after a partial change). */
function checkBanner(b: {
  buttonLabel?: unknown;
  link?: unknown;
  startsAt?: Date | null;
  endsAt?: Date | null;
}): void {
  if (b.buttonLabel && !b.link) throw badField('link', 'is needed for the button');
  if (b.startsAt && b.endsAt && b.endsAt <= b.startsAt) {
    throw badField('endsAt', 'must be after the start');
  }
}

// --- banners ----------------------------------------------------------------------------------

const BANNERS_LOCK = 'content:banners';

const bannerOwner = (id: Types.ObjectId) => ({ type: BANNER_ENTITY, id: id.toHexString() });

/** Shown on the storefront now: switched on and inside its dates. */
export const bannerShowing = (b: BannerRecord, now = new Date()): boolean =>
  b.active && (!b.startsAt || b.startsAt <= now) && (!b.endsAt || b.endsAt > now);

async function bannerImages(
  id: Types.ObjectId,
  input: { imageUploadId?: string; mobileImageUploadId?: string | null },
  before: BannerRecord | null,
  session: ClientSession,
): Promise<Record<string, unknown>> {
  // One upload cannot be both images: replacing one would free the other. Compared as saved.
  const wide = input.imageUploadId ?? before?.imageUploadId.toHexString();
  const phone =
    input.mobileImageUploadId !== undefined
      ? input.mobileImageUploadId
      : (before?.mobileImageUploadId?.toHexString() ?? null);
  if (phone !== null && phone === wide) {
    throw badField('mobileImageUploadId', 'must be another image than the wide one');
  }
  const set: Record<string, unknown> = {};
  if (input.imageUploadId !== undefined) {
    const image = (await replaceImage(
      {
        uploadId: input.imageUploadId,
        purpose: UploadPurpose.BANNER_IMAGE,
        owner: bannerOwner(id),
        previous: before?.imageUploadId ?? null,
      },
      session,
    ))!;
    Object.assign(set, imageColumns('image', image));
  }
  if (input.mobileImageUploadId !== undefined) {
    const image = await replaceImage(
      {
        uploadId: input.mobileImageUploadId,
        purpose: UploadPurpose.BANNER_IMAGE,
        owner: bannerOwner(id),
        previous: before?.mobileImageUploadId ?? null,
      },
      session,
    );
    Object.assign(set, imageColumns('mobileImage', image));
  }
  return set;
}

/** Public: the banners showing now, in order. */
export async function homeBanners(now = new Date()): Promise<BannerRecord[]> {
  const banners = await BannerModel.find({ active: true })
    .sort({ sortOrder: 1, _id: 1 })
    .lean<BannerRecord[]>();
  return banners.filter((b) => bannerShowing(b, now));
}

/** Staff: every banner, shown or not. */
export function listBanners(): Promise<BannerRecord[]> {
  return BannerModel.find({}).sort({ sortOrder: 1, _id: 1 }).lean<BannerRecord[]>();
}

export async function createBanner(actor: Actor, rawInput: unknown): Promise<BannerRecord> {
  const input = parseInput(CreateBannerInput, rawInput);
  checkBanner(input);
  return withTransaction(async (session) => {
    // The lock makes parallel creates take turns, so the limit holds.
    await touchLock(BANNERS_LOCK, session);
    if ((await BannerModel.countDocuments({}, { session })) >= MAX_BANNERS) {
      throw tooMany('banners', MAX_BANNERS);
    }
    const _id = new Types.ObjectId();
    const images = await bannerImages(_id, input, null, session);
    const [doc] = await BannerModel.create(
      [
        {
          _id,
          title: input.title,
          text: input.text ?? null,
          buttonLabel: input.buttonLabel ?? null,
          link: input.link ?? null,
          sortOrder: input.sortOrder ?? 0,
          active: input.active ?? true,
          startsAt: input.startsAt ?? null,
          endsAt: input.endsAt ?? null,
          ...images,
        },
      ],
      { session },
    );
    const banner = doc!.toObject<BannerRecord>();
    await recordAudit(
      {
        actor,
        action: 'banner.create',
        entityType: BANNER_ENTITY,
        entityId: _id,
        after: auditSnapshot(banner),
      },
      session,
    );
    return banner;
  });
}

export async function updateBanner(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<BannerRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateBannerInput, rawInput);
  return withTransaction(async (session) => {
    const before = await BannerModel.findById(id, null, { session }).lean<BannerRecord>();
    if (!before) throw notFound('Banner');
    const { imageUploadId, mobileImageUploadId, ...fields } = input;
    checkBanner({ ...before, ...fields });
    const set: Record<string, unknown> = {
      ...fields,
      ...(await bannerImages(id, { imageUploadId, mobileImageUploadId }, before, session)),
    };
    if (Object.keys(set).length === 0) return before;
    const after = (await BannerModel.findOneAndUpdate(
      { _id: id },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean<BannerRecord>())!;
    await recordChange(
      { actor, action: 'banner.update', entityType: BANNER_ENTITY, entityId: id, before, after },
      session,
    );
    return after;
  });
}

/** Deletes a banner and frees its images (the audit log keeps what it was). */
export async function deleteBanner(actor: Actor, rawId: unknown): Promise<boolean> {
  const id = toObjectId(rawId);
  return withTransaction(async (session) => {
    const before = await BannerModel.findOneAndDelete(
      { _id: id },
      { session },
    ).lean<BannerRecord>();
    if (!before) throw notFound('Banner');
    await detachUpload(before.imageUploadId, session);
    if (before.mobileImageUploadId) await detachUpload(before.mobileImageUploadId, session);
    await recordAudit(
      {
        actor,
        action: 'banner.delete',
        entityType: BANNER_ENTITY,
        entityId: id,
        before: auditSnapshot(before),
      },
      session,
    );
    return true;
  });
}

// --- featured product sections ----------------------------------------------------------------

const SECTIONS_LOCK = 'content:home-sections';

/** Every product of a section must exist; drafts may be listed (the storefront hides them). */
async function checkProducts(ids: string[], session: ClientSession): Promise<Types.ObjectId[]> {
  const objectIds = ids.map((id) => new Types.ObjectId(id));
  const found = await ProductModel.countDocuments({ _id: { $in: objectIds } }, { session });
  if (found !== objectIds.length) throw badField('productIds', 'lists an unknown product');
  return objectIds;
}

/** A section, with its sellable products when they are already known. */
export type HomeSectionView = HomeSectionRecord & { visibleProducts?: ProductRecord[] };

/** Public: the switched-on sections, each with only its products that can be sold, in order. */
export async function homeSections(): Promise<HomeSectionView[]> {
  const sections = await HomeSectionModel.find({ active: true })
    .sort({ sortOrder: 1, _id: 1 })
    .lean<HomeSectionRecord[]>();
  const visible = await publicProductsByIds(sections.flatMap((s) => s.productIds));
  return sections
    .map((section) => ({
      ...section,
      visibleProducts: section.productIds
        .map((id) => visible.get(id.toHexString()))
        .filter((p): p is ProductRecord => p !== undefined),
    }))
    .filter((s) => s.visibleProducts.length > 0);
}

/** Staff: every section. */
export function listHomeSections(): Promise<HomeSectionRecord[]> {
  return HomeSectionModel.find({}).sort({ sortOrder: 1, _id: 1 }).lean<HomeSectionRecord[]>();
}

export async function createHomeSection(
  actor: Actor,
  rawInput: unknown,
): Promise<HomeSectionRecord> {
  const input = parseInput(CreateSectionInput, rawInput);
  return withTransaction(async (session) => {
    await touchLock(SECTIONS_LOCK, session);
    if ((await HomeSectionModel.countDocuments({}, { session })) >= MAX_HOME_SECTIONS) {
      throw tooMany('home sections', MAX_HOME_SECTIONS);
    }
    const [doc] = await HomeSectionModel.create(
      [
        {
          title: input.title,
          productIds: await checkProducts(input.productIds, session),
          sortOrder: input.sortOrder ?? 0,
          active: input.active ?? true,
        },
      ],
      { session },
    );
    const section = doc!.toObject<HomeSectionRecord>();
    await recordAudit(
      {
        actor,
        action: 'home_section.create',
        entityType: HOME_SECTION_ENTITY,
        entityId: section._id,
        after: auditSnapshot(section),
      },
      session,
    );
    return section;
  });
}

export async function updateHomeSection(
  actor: Actor,
  rawId: unknown,
  rawInput: unknown,
): Promise<HomeSectionRecord> {
  const id = toObjectId(rawId);
  const input = parseInput(UpdateSectionInput, rawInput);
  return withTransaction(async (session) => {
    const before = await HomeSectionModel.findById(id, null, { session }).lean<HomeSectionRecord>();
    if (!before) throw notFound('HomeSection');
    const { productIds, ...fields } = input;
    const set: Record<string, unknown> = { ...fields };
    if (productIds) set.productIds = await checkProducts(productIds, session);
    if (Object.keys(set).length === 0) return before;
    const after = (await HomeSectionModel.findOneAndUpdate(
      { _id: id },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean<HomeSectionRecord>())!;
    await recordChange(
      {
        actor,
        action: 'home_section.update',
        entityType: HOME_SECTION_ENTITY,
        entityId: id,
        before,
        after,
      },
      session,
    );
    return after;
  });
}

export async function deleteHomeSection(actor: Actor, rawId: unknown): Promise<boolean> {
  const id = toObjectId(rawId);
  return withTransaction(async (session) => {
    const before = await HomeSectionModel.findOneAndDelete(
      { _id: id },
      { session },
    ).lean<HomeSectionRecord>();
    if (!before) throw notFound('HomeSection');
    await recordAudit(
      {
        actor,
        action: 'home_section.delete',
        entityType: HOME_SECTION_ENTITY,
        entityId: id,
        before: auditSnapshot(before),
      },
      session,
    );
    return true;
  });
}

// --- info pages -------------------------------------------------------------------------------

/** Public: a published page, or null (a page not written or not published yet). */
export async function publishedInfoPage(rawKey: unknown): Promise<InfoPageRecord | null> {
  const key = parseInput(zInfoPageKey, rawKey);
  return InfoPageModel.findOne({ key, published: true }).lean<InfoPageRecord>();
}

/** Public: the published pages (for the footer), in the fixed key order. */
export async function publishedInfoPages(): Promise<InfoPageRecord[]> {
  const pages = await InfoPageModel.find({ published: true }).lean<InfoPageRecord[]>();
  return sortByKey(pages);
}

/** Staff: every page written so far, published or not. */
export async function listInfoPages(): Promise<InfoPageRecord[]> {
  return sortByKey(await InfoPageModel.find({}).lean<InfoPageRecord[]>());
}

const sortByKey = (pages: InfoPageRecord[]) =>
  pages.sort((a, b) => INFO_PAGE_KEYS.indexOf(a.key) - INFO_PAGE_KEYS.indexOf(b.key));

/** Writes a whole page (the first save creates it). Audited with what changed. */
export async function saveInfoPage(
  actor: Actor,
  rawKey: unknown,
  rawInput: unknown,
): Promise<InfoPageRecord> {
  const key: InfoPageKey = parseInput(zInfoPageKey, rawKey);
  const input = parseInput(SaveInfoPageInput, rawInput);
  return withTransaction(async (session) => {
    const before = await InfoPageModel.findOne({ key }, null, { session }).lean<InfoPageRecord>();
    const id = before?._id ?? new Types.ObjectId();
    const set: Record<string, unknown> = {
      title: input.title,
      intro: input.intro ?? null,
      sections: input.sections.map((s) => ({ heading: s.heading ?? null, body: s.body })),
      published: input.published,
    };
    if (input.imageUploadId !== undefined) {
      const image = await replaceImage(
        {
          uploadId: input.imageUploadId,
          purpose: UploadPurpose.PAGE_IMAGE,
          owner: { type: INFO_PAGE_ENTITY, id: id.toHexString() },
          previous: before?.imageUploadId ?? null,
        },
        session,
      );
      Object.assign(set, imageColumns('image', image));
    }
    // The unique key makes a parallel first save of the same page fail and retry as an update.
    const after = await InfoPageModel.findOneAndUpdate(
      { key },
      { $set: set, $setOnInsert: { _id: id, key } },
      { upsert: true, returnDocument: 'after', session },
    ).lean<InfoPageRecord>();
    await recordChange(
      {
        actor,
        action: 'info_page.save',
        entityType: INFO_PAGE_ENTITY,
        entityId: id,
        before: before ?? {},
        after,
      },
      session,
    );
    return after;
  });
}
