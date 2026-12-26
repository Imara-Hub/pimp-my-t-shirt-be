import { MAX_RESERVATION_LINES } from './stock.js';

/** A cart is deleted this long after its last change. */
export const CART_TTL_DAYS = 30;
/** Every line must fit in one stock reservation at checkout. */
export const MAX_CART_LINES = MAX_RESERVATION_LINES;
/** Most of one variant in one cart. */
export const MAX_LINE_QUANTITY = 20;

/**
 * Per-IP limits, per 10 minutes. Generous on purpose: many mobile buyers share one carrier IP, and a
 * TikTok live sends many at once. (Until Feature 18 sets `trust proxy`, all requests may look like
 * the proxy's IP.)
 */
export const CART_LIMIT_WINDOW_SECONDS = 10 * 60;
export const CART_CREATES_PER_IP = 120;
export const CART_WRITES_PER_IP = 1200;

export const PaymentMethod = {
  /** Mobile money now, through the gateway (Feature 11). */
  ONLINE: 'ONLINE',
  /** Cash or mobile money at delivery or pickup, after SMS confirmation. */
  PAY_ON_DELIVERY: 'PAY_ON_DELIVERY',
} as const;
export type PaymentMethod = (typeof PaymentMethod)[keyof typeof PaymentMethod];

/** Something the buyer must see or fix before checkout. Stable codes: the frontend translates them. */
export const CartIssueCode = {
  /** The price is not the one the buyer saw when adding the line (details: seen and current). */
  PRICE_CHANGED: 'PRICE_CHANGED',
  /** None left. */
  OUT_OF_STOCK: 'OUT_OF_STOCK',
  /** Fewer left than the line asks for (details: available). */
  NOT_ENOUGH_STOCK: 'NOT_ENOUGH_STOCK',
  /** No longer for sale: product unpublished or archived, variant or category switched off. */
  UNAVAILABLE: 'UNAVAILABLE',
  /** The chosen delivery zone was switched off, or pickup was. */
  DELIVERY_UNAVAILABLE: 'DELIVERY_UNAVAILABLE',
  /** Fewer left at the live price than the line asks for (details: quantityLeft; 0 = sold out). */
  LIVE_SOLD_OUT: 'LIVE_SOLD_OUT',
  /** The discount code can no longer be used (details: discountRefusal). Remove it or fix the cart. */
  DISCOUNT_UNAVAILABLE: 'DISCOUNT_UNAVAILABLE',
  /** Orders are not open yet (no SMS gateway and no payment gateway): catalogue only. */
  ORDERS_CLOSED: 'ORDERS_CLOSED',
  /**
   * Orders are open, but there is no way to pay for this cart: pay on delivery is off for this delivery
   * choice (or this live session) and online payment is not available yet. Another choice may allow it.
   */
  NO_PAYMENT_METHOD: 'NO_PAYMENT_METHOD',
} as const;
export type CartIssueCode = (typeof CartIssueCode)[keyof typeof CartIssueCode];
