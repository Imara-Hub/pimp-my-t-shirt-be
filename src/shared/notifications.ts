/** Messages to buyers (SMS always, email when the buyer gave one), in their language. */
export const BuyerTemplate = {
  ORDER_CONFIRMED: 'ORDER_CONFIRMED',
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  SHIPPED: 'SHIPPED',
  READY_FOR_PICKUP: 'READY_FOR_PICKUP',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED',
  /** Custom order (Feature 15): the quote and preview are ready to approve. */
  CUSTOM_QUOTED: 'CUSTOM_QUOTED',
} as const;
export type BuyerTemplate = (typeof BuyerTemplate)[keyof typeof BuyerTemplate];

/** Alerts to staff (email), in Swahili and English. */
export const StaffTemplate = {
  NEW_ORDER: 'NEW_ORDER',
  /** A buyer sent a custom design to quote. */
  CUSTOM_SUBMITTED: 'CUSTOM_SUBMITTED',
  REFUND_DUE: 'REFUND_DUE',
  LOW_STOCK: 'LOW_STOCK',
} as const;
export type StaffTemplate = (typeof StaffTemplate)[keyof typeof StaffTemplate];

export type NotificationTemplate = BuyerTemplate | StaffTemplate;

export const NotificationChannel = { SMS: 'SMS', EMAIL: 'EMAIL' } as const;
export type NotificationChannel = (typeof NotificationChannel)[keyof typeof NotificationChannel];

export const NotificationStatus = {
  PENDING: 'PENDING',
  SENT: 'SENT',
  /** Gave up after MAX_SEND_ATTEMPTS. */
  FAILED: 'FAILED',
} as const;
export type NotificationStatus = (typeof NotificationStatus)[keyof typeof NotificationStatus];

/** Tries before an outbox message is given up. */
export const MAX_SEND_ATTEMPTS = 6;
/** Wait before try n+1 (seconds): 1 min, 5 min, 15 min, 1 h, 3 h. */
export const RETRY_DELAYS_SECONDS = [60, 300, 900, 3600, 10_800] as const;
/** A claimed message is someone else's for this long (a crashed sender's claim runs out). */
export const SEND_CLAIM_SECONDS = 120;
/** Reports and day keys use the shop's time zone (rule 18). */
export const SHOP_TIME_ZONE = 'Africa/Dar_es_Salaam';
