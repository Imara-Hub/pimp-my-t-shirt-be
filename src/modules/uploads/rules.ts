import type { ImageVariantSpec } from '../../lib/images.js';
import { StaffRole } from '../../shared/roles.js';

export const UploadPurpose = {
  PRODUCT_PHOTO: 'PRODUCT_PHOTO',
  SHOP_LOGO: 'SHOP_LOGO',
  /** Shop content for the storefront: category tiles, home banners, info pages. */
  CATEGORY_IMAGE: 'CATEGORY_IMAGE',
  BANNER_IMAGE: 'BANNER_IMAGE',
  PAGE_IMAGE: 'PAGE_IMAGE',
  CUSTOMER_DESIGN: 'CUSTOMER_DESIGN',
  /** Staff's preview of a custom order (Feature 15): private, kept unchanged, read via signed links. */
  CUSTOM_PREVIEW: 'CUSTOM_PREVIEW',
} as const;
export type UploadPurpose = (typeof UploadPurpose)[keyof typeof UploadPurpose];

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const DESIGN_TYPES = [...IMAGE_TYPES, 'application/pdf'] as const;

const MB = 1024 * 1024;

interface BaseRule {
  maxBytes: number;
  types: readonly string[];
}

export interface ImageRule extends BaseRule {
  kind: 'image';
  /** Public bucket folder for the WebP variants. */
  folder: string;
  variants: readonly ImageVariantSpec[];
  /** Who may upload it (OWNER always may). */
  roles: readonly StaffRole[];
}

export interface DesignRule extends BaseRule {
  kind: 'design';
}

export const UPLOAD_RULES: Record<UploadPurpose, ImageRule | DesignRule> = {
  PRODUCT_PHOTO: {
    kind: 'image',
    maxBytes: 10 * MB,
    types: IMAGE_TYPES,
    folder: 'products',
    variants: [
      { name: 'large', maxSize: 1600, quality: 82 },
      { name: 'thumb', maxSize: 400, quality: 78 },
    ],
    roles: [StaffRole.OWNER, StaffRole.MANAGER],
  },
  SHOP_LOGO: {
    kind: 'image',
    maxBytes: 10 * MB,
    types: IMAGE_TYPES,
    folder: 'shop',
    variants: [
      { name: 'large', maxSize: 800, quality: 90 },
      { name: 'thumb', maxSize: 200, quality: 85 },
    ],
    roles: [StaffRole.OWNER],
  },
  CATEGORY_IMAGE: {
    kind: 'image',
    maxBytes: 10 * MB,
    types: IMAGE_TYPES,
    folder: 'categories',
    variants: [
      { name: 'large', maxSize: 1200, quality: 82 },
      { name: 'thumb', maxSize: 400, quality: 78 },
    ],
    roles: [StaffRole.OWNER, StaffRole.MANAGER],
  },
  // Wide home page slides: a larger version for big screens.
  BANNER_IMAGE: {
    kind: 'image',
    maxBytes: 10 * MB,
    types: IMAGE_TYPES,
    folder: 'banners',
    variants: [
      { name: 'large', maxSize: 2400, quality: 80 },
      { name: 'thumb', maxSize: 640, quality: 78 },
    ],
    roles: [StaffRole.OWNER, StaffRole.MANAGER],
  },
  PAGE_IMAGE: {
    kind: 'image',
    maxBytes: 10 * MB,
    types: IMAGE_TYPES,
    folder: 'pages',
    variants: [
      { name: 'large', maxSize: 1600, quality: 82 },
      { name: 'thumb', maxSize: 400, quality: 78 },
    ],
    roles: [StaffRole.OWNER, StaffRole.MANAGER],
  },
  // Customer designs are printed as uploaded: the original is kept unchanged.
  CUSTOMER_DESIGN: { kind: 'design', maxBytes: 50 * MB, types: DESIGN_TYPES },
  CUSTOM_PREVIEW: { kind: 'design', maxBytes: 20 * MB, types: DESIGN_TYPES },
};

/** Minutes the presigned upload link stays valid. */
export const UPLOAD_LINK_SECONDS = 10 * 60;
/** Lifetime of a signed design download link. */
export const DESIGN_LINK_SECONDS = 5 * 60;
/** Uploads not attached to anything after this long are deleted by the cleanup job. */
export const UNATTACHED_TTL_MS = 24 * 60 * 60 * 1000;
/** A PROCESSING claim older than this is treated as abandoned (the server died mid-way). */
export const PROCESSING_STALE_MS = 5 * 60 * 1000;
/** Bytes read to detect a design's real type without downloading all of it. */
export const SNIFF_BYTES = 4100;
