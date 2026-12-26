import { Types, type ClientSession } from 'mongoose';
import { firstFreeSlug, slugFamilyRegex, slugify } from '../../lib/slug.js';
import { auditSnapshot, recordAudit, recordChange, SYSTEM_ACTOR } from '../audit/service.js';
import { ProductStatus } from '../../shared/catalogue.js';
import {
  CATEGORY_ENTITY,
  CategoryModel,
  ProductModel,
  type CategoryRecord,
  type ProductRecord,
} from './model.js';

/** A POS category as the POS's onlineCatalogue gives it. */
export interface PosCategoryData {
  id: string;
  name: string;
  active: boolean;
}

const POS_CATEGORY_NAME_MAX = 60;
const posCategoryName = (name: string) => name.trim().slice(0, POS_CATEGORY_NAME_MAX) || 'T-shirts';

/** Names compared ignoring case and spaces ("Printed  tees" = "printed tees"). */
const sameName = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/** The online category linked to a POS category; null when there is none (yet). */
export async function posLinkedCategory(
  posCategoryId: string | null,
  session?: ClientSession,
): Promise<Types.ObjectId | null> {
  if (!posCategoryId) return null;
  const category = await CategoryModel.findOne({ posCategoryId }, { _id: 1 }, { session }).lean<
    Pick<CategoryRecord, '_id'>
  >();
  return category?._id ?? null;
}

/** A POS product's category follows the POS's: it is not changed here (a printed design's is). */
export const categoryFromPos = (product: Pick<ProductRecord, 'pos'>): boolean =>
  Boolean(product.pos);

/**
 * Makes the online categories the POS's, inside the sync's transaction. A POS category not linked yet
 * takes the online category of the same name (keeping its picture and description), or a new one.
 * Name and on/off follow the POS (audited). Online categories that are not the POS's are switched off,
 * as products are filed in the POS's categories. Returns how many categories were made.
 */
export async function applyPosCategories(
  categories: readonly PosCategoryData[],
  session: ClientSession,
): Promise<number> {
  let created = 0;
  for (const pos of categories) {
    const name = posCategoryName(pos.name);
    let before = await CategoryModel.findOne({ posCategoryId: pos.id }, null, {
      session,
    }).lean<CategoryRecord>();
    if (!before) {
      const unlinked = await CategoryModel.find({ posCategoryId: null }, null, {
        session,
      }).lean<CategoryRecord[]>();
      before = unlinked.find((c) => sameName(c.name.en, name) || sameName(c.name.sw, name)) ?? null;
    }
    if (!before) {
      await createPosCategory(pos, name, session);
      created += 1;
      continue;
    }
    const set: Record<string, unknown> = { posCategoryId: pos.id };
    if (before.name.sw !== name || before.name.en !== name) set.name = { sw: name, en: name };
    if (before.active !== pos.active) set.active = pos.active;
    if (before.posCategoryId === pos.id && Object.keys(set).length === 1) continue;
    const after = (await CategoryModel.findOneAndUpdate(
      { _id: before._id },
      { $set: set },
      { returnDocument: 'after', session },
    ).lean<CategoryRecord>())!;
    await recordChange(
      {
        actor: SYSTEM_ACTOR,
        action: 'category.pos_sync',
        entityType: CATEGORY_ENTITY,
        entityId: before._id,
        before,
        after,
      },
      session,
    );
  }
  // A POS that sends no categories (none made yet) leaves the online ones as they are.
  if (categories.length > 0) await switchOffOthers(session);
  return created;
}

async function createPosCategory(
  pos: PosCategoryData,
  name: string,
  session: ClientSession,
): Promise<void> {
  const base = slugify(name, 'category');
  const taken = await CategoryModel.find(
    { slug: slugFamilyRegex(base) },
    { slug: 1 },
    { session },
  ).lean<{ slug: string }[]>();
  const [doc] = await CategoryModel.create(
    [
      {
        _id: new Types.ObjectId(),
        name: { sw: name, en: name },
        slug: firstFreeSlug(
          base,
          taken.map((t) => t.slug),
        ),
        sortOrder: 0,
        active: pos.active,
        description: null,
        imageUploadId: null,
        imageKey: null,
        imageThumbnailKey: null,
        posCategoryId: pos.id,
      },
    ],
    { session },
  );
  const category = doc!.toObject<CategoryRecord>();
  await recordAudit(
    {
      actor: SYSTEM_ACTOR,
      action: 'category.pos_create',
      entityType: CATEGORY_ENTITY,
      entityId: category._id,
      after: auditSnapshot(category),
    },
    session,
  );
}

/** A published product in the category that is not a POS product (printed designs made here). */
async function hasOwnProductsOnSale(
  categoryId: Types.ObjectId,
  session: ClientSession,
): Promise<boolean> {
  const found = await ProductModel.exists({
    categoryId,
    status: ProductStatus.PUBLISHED,
    pos: null,
  }).session(session);
  return found !== null;
}

/**
 * Online categories that are not the POS's are switched off (audited); their products stay in them. One
 * that still has a product on sale that is not a POS product (a printed design made here) stays on, so the
 * design does not vanish from the shop: it switches off by itself once staff move those to a POS category.
 */
async function switchOffOthers(session: ClientSession): Promise<void> {
  const others = await CategoryModel.find({ posCategoryId: null, active: true }, null, {
    session,
  }).lean<CategoryRecord[]>();
  for (const before of others) {
    if (await hasOwnProductsOnSale(before._id, session)) continue;
    const after = (await CategoryModel.findOneAndUpdate(
      { _id: before._id, active: true },
      { $set: { active: false } },
      { returnDocument: 'after', session },
    ).lean<CategoryRecord>())!;
    await recordChange(
      {
        actor: SYSTEM_ACTOR,
        action: 'category.pos_off',
        entityType: CATEGORY_ENTITY,
        entityId: before._id,
        before,
        after,
      },
      session,
    );
  }
}
