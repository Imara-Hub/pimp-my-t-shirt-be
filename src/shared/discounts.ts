export const DiscountType = {
  /** A percent of the items (whole percent, 1 to 100), rounded down to whole shillings. */
  PERCENT: 'PERCENT',
  /** A fixed amount in TZS, never more than the items it applies to. */
  FIXED: 'FIXED',
} as const;
export type DiscountType = (typeof DiscountType)[keyof typeof DiscountType];

/** Why a code cannot be used now. Stable: the frontend translates them. */
export const DiscountRefusal = {
  NOT_FOUND: 'NOT_FOUND',
  INACTIVE: 'INACTIVE',
  NOT_STARTED: 'NOT_STARTED',
  ENDED: 'ENDED',
  /** Its total uses are taken. */
  USED_UP: 'USED_UP',
  /** The items are below its minimum order (details: minOrderAmount). */
  BELOW_MINIMUM: 'BELOW_MINIMUM',
  /** Every item is at a live price and the session does not allow discounts. */
  NOT_FOR_LIVE: 'NOT_FOR_LIVE',
} as const;
export type DiscountRefusal = (typeof DiscountRefusal)[keyof typeof DiscountRefusal];

/** Codes are stored upper case: letters, digits and dashes. */
export const DISCOUNT_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,29}$/;
/** Per IP, per 10 minutes: codes tried on a cart (stops guessing; generous for shared carrier IPs). */
export const DISCOUNT_TRIES_PER_IP = 60;
export const DISCOUNT_LIMIT_WINDOW_SECONDS = 10 * 60;
