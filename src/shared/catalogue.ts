/** Shirt sizes, in display order. GraphQL enum names cannot start with a digit, so 3XL is XXXL. */
export const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'] as const;
export type Size = (typeof SIZES)[number];

export const ProductStatus = {
  DRAFT: 'DRAFT',
  PUBLISHED: 'PUBLISHED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type ProductStatus = (typeof ProductStatus)[keyof typeof ProductStatus];

/**
 * The only status changes allowed (rule 9). Archived products go back to DRAFT before they can be
 * published again, so they pass the publish checks.
 */
export const PRODUCT_TRANSITIONS: Record<ProductStatus, readonly ProductStatus[]> = {
  DRAFT: ['PUBLISHED', 'ARCHIVED'],
  PUBLISHED: ['DRAFT', 'ARCHIVED'],
  ARCHIVED: ['DRAFT'],
};

/**
 * Shared colour groups for the storefront colour filter. Each product colour has its own name and
 * hex code, and belongs to one of these.
 */
export const COLOUR_FAMILIES = [
  'BLACK',
  'WHITE',
  'GREY',
  'NAVY',
  'BLUE',
  'RED',
  'MAROON',
  'GREEN',
  'YELLOW',
  'ORANGE',
  'PINK',
  'PURPLE',
  'BROWN',
  'BEIGE',
  'MULTI',
] as const;
export type ColourFamily = (typeof COLOUR_FAMILIES)[number];

export const ProductSort = {
  NEWEST: 'NEWEST',
  PRICE_LOW_HIGH: 'PRICE_LOW_HIGH',
  PRICE_HIGH_LOW: 'PRICE_HIGH_LOW',
  NAME: 'NAME',
} as const;
export type ProductSort = (typeof ProductSort)[keyof typeof ProductSort];

export const MAX_COLOURS_PER_PRODUCT = 20;
export const MAX_PHOTOS_PER_COLOUR = 10;
export const MAX_VARIANTS_PER_CALL = 50;
