import mongoose, { Schema, type Types } from 'mongoose';
import { localizedTextSchema, type LocalizedText } from '../../shared/localized.js';

/** Shop content the storefront shows, all managed by OWNER and MANAGER from the dashboard. */

export const BANNER_ENTITY = 'Banner';
export const HOME_SECTION_ENTITY = 'HomeSection';
export const INFO_PAGE_ENTITY = 'InfoPage';

/** At most this many banners and home sections exist (shown or not). */
export const MAX_BANNERS = 20;
export const MAX_HOME_SECTIONS = 10;
export const MAX_SECTION_PRODUCTS = 24;
export const MAX_PAGE_SECTIONS = 40;

export const INFO_PAGE_KEYS = [
  'ABOUT',
  'DELIVERY',
  'RETURNS',
  'SIZE_GUIDE',
  'FAQ',
  'TERMS',
  'PRIVACY',
] as const;
export type InfoPageKey = (typeof INFO_PAGE_KEYS)[number];

const imageFields = (prefix: string) => ({
  [`${prefix}UploadId`]: { type: Schema.Types.ObjectId, default: null },
  [`${prefix}Key`]: { type: String, default: null },
  [`${prefix}ThumbnailKey`]: { type: String, default: null },
});

// --- home page banners ------------------------------------------------------------------------

export interface BannerRecord {
  _id: Types.ObjectId;
  title: LocalizedText;
  text: LocalizedText | null;
  buttonLabel: LocalizedText | null;
  /** A storefront path ("/products/classic-tee") or an https link. */
  link: string | null;
  /** The wide image (required). */
  imageUploadId: Types.ObjectId;
  imageKey: string;
  imageThumbnailKey: string;
  /** An optional tall image for phones; the wide one is used when there is none. */
  mobileImageUploadId: Types.ObjectId | null;
  mobileImageKey: string | null;
  mobileImageThumbnailKey: string | null;
  sortOrder: number;
  active: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const bannerSchema = new Schema<BannerRecord>(
  {
    title: { type: localizedTextSchema, required: true },
    text: { type: localizedTextSchema, default: null },
    buttonLabel: { type: localizedTextSchema, default: null },
    link: { type: String, default: null },
    imageUploadId: { type: Schema.Types.ObjectId, required: true },
    imageKey: { type: String, required: true },
    imageThumbnailKey: { type: String, required: true },
    ...imageFields('mobileImage'),
    sortOrder: { type: Number, required: true, default: 0 },
    active: { type: Boolean, required: true, default: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);
bannerSchema.index({ active: 1, sortOrder: 1, _id: 1 });

export const BannerModel = mongoose.model<BannerRecord>('Banner', bannerSchema, 'banners');

// --- featured product sections ----------------------------------------------------------------

export interface HomeSectionRecord {
  _id: Types.ObjectId;
  title: LocalizedText;
  /** In display order. The storefront shows only the ones that can be sold. */
  productIds: Types.ObjectId[];
  sortOrder: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const homeSectionSchema = new Schema<HomeSectionRecord>(
  {
    title: { type: localizedTextSchema, required: true },
    productIds: { type: [Schema.Types.ObjectId], required: true },
    sortOrder: { type: Number, required: true, default: 0 },
    active: { type: Boolean, required: true, default: true },
  },
  { timestamps: true, versionKey: false },
);
homeSectionSchema.index({ active: 1, sortOrder: 1, _id: 1 });

export const HomeSectionModel = mongoose.model<HomeSectionRecord>(
  'HomeSection',
  homeSectionSchema,
  'home_sections',
);

// --- info pages -------------------------------------------------------------------------------

export interface InfoPageSectionRecord {
  heading: LocalizedText | null;
  /** Plain text; blank lines separate paragraphs. Never HTML. */
  body: LocalizedText;
}

export interface InfoPageRecord {
  _id: Types.ObjectId;
  key: InfoPageKey;
  title: LocalizedText;
  intro: LocalizedText | null;
  sections: InfoPageSectionRecord[];
  imageUploadId: Types.ObjectId | null;
  imageKey: string | null;
  imageThumbnailKey: string | null;
  published: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const infoPageSectionSchema = new Schema<InfoPageSectionRecord>(
  {
    heading: { type: localizedTextSchema, default: null },
    body: { type: localizedTextSchema, required: true },
  },
  { _id: false },
);

const infoPageSchema = new Schema<InfoPageRecord>(
  {
    key: { type: String, enum: INFO_PAGE_KEYS, required: true },
    title: { type: localizedTextSchema, required: true },
    intro: { type: localizedTextSchema, default: null },
    sections: { type: [infoPageSectionSchema], default: [] },
    ...imageFields('image'),
    published: { type: Boolean, required: true, default: false },
  },
  { timestamps: true, versionKey: false },
);
infoPageSchema.index({ key: 1 }, { unique: true });

export const InfoPageModel = mongoose.model<InfoPageRecord>(
  'InfoPage',
  infoPageSchema,
  'info_pages',
);
