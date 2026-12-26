export const DeliveryMethod = {
  /** To the buyer's address in a delivery zone. */
  DELIVERY: 'DELIVERY',
  /** Collected from the shop's pickup address; always free. */
  PICKUP: 'PICKUP',
} as const;
export type DeliveryMethod = (typeof DeliveryMethod)[keyof typeof DeliveryMethod];

/** Why pay on delivery (or at pickup) is not offered; null when it is. */
export const PayOnDeliveryBlock = {
  /** Switched off for the whole shop. */
  SHOP_DISABLED: 'SHOP_DISABLED',
  /** Switched off for this delivery zone. */
  ZONE_DISABLED: 'ZONE_DISABLED',
  /** The order total is above the shop's maximum for pay on delivery. */
  OVER_MAXIMUM: 'OVER_MAXIMUM',
} as const;
export type PayOnDeliveryBlock = (typeof PayOnDeliveryBlock)[keyof typeof PayOnDeliveryBlock];

/** Highest delivery fee a zone can have (TZS). */
export const MAX_DELIVERY_FEE = 1_000_000;
/** Longest delivery estimate, in days. */
export const MAX_DELIVERY_DAYS = 60;
