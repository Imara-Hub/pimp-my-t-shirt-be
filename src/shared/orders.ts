import type { TransitionTable } from '../lib/state-machine.js';

export const OrderStatus = {
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  PACKED: 'PACKED',
  SHIPPED: 'SHIPPED',
  DELIVERED: 'DELIVERED',
  READY_FOR_PICKUP: 'READY_FOR_PICKUP',
  PICKED_UP: 'PICKED_UP',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
  DELIVERY_FAILED: 'DELIVERY_FAILED',
  RETURNED: 'RETURNED',
} as const;
export type OrderStatus = (typeof OrderStatus)[keyof typeof OrderStatus];

/** Spec section 6. Rule 9: every change goes through this table; anything not listed is refused. */
export const ORDER_TRANSITIONS: TransitionTable<OrderStatus> = {
  PENDING: ['CONFIRMED', 'EXPIRED', 'CANCELLED'],
  CONFIRMED: ['PACKED', 'CANCELLED'],
  PACKED: ['SHIPPED', 'READY_FOR_PICKUP', 'CANCELLED'],
  SHIPPED: ['DELIVERED', 'DELIVERY_FAILED'],
  READY_FOR_PICKUP: ['PICKED_UP', 'CANCELLED'],
  DELIVERY_FAILED: ['SHIPPED', 'RETURNED'],
  // The only way out of EXPIRED: a valid payment that arrives late and gets its stock back (Feature 11).
  EXPIRED: ['CONFIRMED'],
  DELIVERED: [],
  PICKED_UP: [],
  CANCELLED: [],
  RETURNED: [],
};

/** Separate from the order status (spec section 6). */
export const PaymentStatus = {
  UNPAID: 'UNPAID',
  PENDING: 'PENDING',
  PARTIALLY_PAID: 'PARTIALLY_PAID',
  PAID: 'PAID',
  REFUND_DUE: 'REFUND_DUE',
  REFUNDED: 'REFUNDED',
} as const;
export type PaymentStatus = (typeof PaymentStatus)[keyof typeof PaymentStatus];

/** The order's payment status (rule 9). PENDING: a mobile-money prompt is waiting for the buyer. */
export const PAYMENT_STATUS_TRANSITIONS: TransitionTable<PaymentStatus> = {
  // REFUND_DUE: money arrived (e.g. a late success on a failed attempt) that the order cannot take.
  UNPAID: ['PENDING', 'PARTIALLY_PAID', 'PAID', 'REFUND_DUE'],
  PENDING: ['UNPAID', 'PARTIALLY_PAID', 'PAID', 'REFUND_DUE'],
  PARTIALLY_PAID: ['PAID', 'REFUND_DUE'],
  PAID: ['REFUND_DUE'],
  REFUND_DUE: ['REFUNDED'],
  REFUNDED: [],
};

export const OrderChannel = {
  WEB: 'WEB',
  /** Set from the live session (Feature 14), never by the client. */
  TIKTOK_LIVE: 'TIKTOK_LIVE',
} as const;
export type OrderChannel = (typeof OrderChannel)[keyof typeof OrderChannel];

/** Order statuses staff set by hand (Feature 12). The others come from the buyer or the system. */
export const STAFF_ORDER_STATUSES = [
  'PACKED',
  'SHIPPED',
  'READY_FOR_PICKUP',
  'DELIVERED',
  'PICKED_UP',
  'DELIVERY_FAILED',
  'RETURNED',
] as const satisfies readonly OrderStatus[];
export type StaffOrderStatus = (typeof STAFF_ORDER_STATUSES)[number];

/** Money collected at delivery or pickup. MOBILE_MONEY needs the transaction reference. */
export const CollectionMethod = { CASH: 'CASH', MOBILE_MONEY: 'MOBILE_MONEY' } as const;
export type CollectionMethod = (typeof CollectionMethod)[keyof typeof CollectionMethod];

/** How a manual refund was paid out (the reference is required). */
export const RefundMethod = {
  MOBILE_MONEY: 'MOBILE_MONEY',
  CASH: 'CASH',
  BANK_TRANSFER: 'BANK_TRANSFER',
} as const;
export type RefundMethod = (typeof RefundMethod)[keyof typeof RefundMethod];

/** Limits on staff input. */
export const MAX_ORDER_NOTES = 200;
export const MAX_NOTE_LENGTH = 1000;

/** Staff order numbers: W-000001. */
export const ORDER_NUMBER_PREFIX = 'W';
export const ORDER_SEQUENCE = 'order';
/** Public codes: 8 readable characters, shown as XXXX-XXXX. */
export const PUBLIC_CODE_LENGTH = 8;
/** Reservation reference for an order: `order:<id>`. */
export const ORDER_REFERENCE_PREFIX = 'order:';

/** Per-IP limits, per 10 minutes (generous: buyers share carrier IPs during a live). */
export const ORDER_LIMIT_WINDOW_SECONDS = 10 * 60;
export const CHECKOUTS_PER_IP = 60;
export const ORDER_CODE_REQUESTS_PER_IP = 60;
export const TRACKING_REQUESTS_PER_IP = 60;
