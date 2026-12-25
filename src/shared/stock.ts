/** Why stock was received. OTHER needs a note. */
export const RECEIVE_REASONS = ['NEW_STOCK', 'RETURNED', 'OTHER'] as const;
/** Why a stock count was corrected. OTHER needs a note. */
export const ADJUST_REASONS = ['STOCK_COUNT', 'FOUND', 'CORRECTION', 'OTHER'] as const;
/** Why stock was taken off the shelf for good. OTHER needs a note. */
export const WRITE_OFF_REASONS = ['DAMAGED', 'LOST', 'STOLEN', 'SAMPLE', 'OTHER'] as const;

export const StockMovementType = {
  RECEIVE: 'RECEIVE',
  ADJUST: 'ADJUST',
  WRITE_OFF: 'WRITE_OFF',
  /** Held for an order (reserved +). */
  RESERVE: 'RESERVE',
  /** A hold given back: expired, cancelled (reserved -). */
  RELEASE: 'RELEASE',
  /** Left the shelf: shipped, picked up, printing started (on hand - and reserved -). */
  COMMIT: 'COMMIT',
  /** The POS's stock changed (a till sale, a delivery, a print order): what changed, applied here. */
  POS_SYNC: 'POS_SYNC',
} as const;
export type StockMovementType = (typeof StockMovementType)[keyof typeof StockMovementType];

/** Rule 6. */
export const ReservationStatus = {
  /** Waiting for payment or SMS confirmation; has an expiry. */
  HELD: 'HELD',
  /** The order is confirmed; no expiry. */
  CONFIRMED: 'CONFIRMED',
  /** The stock left the shelf. */
  COMMITTED: 'COMMITTED',
  /** Given back to available stock. */
  RELEASED: 'RELEASED',
} as const;
export type ReservationStatus = (typeof ReservationStatus)[keyof typeof ReservationStatus];

/** The only reservation changes allowed (rule 9). */
export const RESERVATION_TRANSITIONS: Record<ReservationStatus, readonly ReservationStatus[]> = {
  HELD: ['CONFIRMED', 'RELEASED'],
  CONFIRMED: ['COMMITTED', 'RELEASED'],
  COMMITTED: [],
  RELEASED: [],
};

/** Largest quantity in one stock change or reservation line. */
export const MAX_STOCK_QUANTITY = 10_000;
/** Shop-wide default: a variant with this many or fewer available is "low" and "few left". */
export const DEFAULT_LOW_STOCK_THRESHOLD = 3;

/** Why a reservation was given back. Later features add their own (e.g. payment failed). */
export const ReleaseReason = {
  /** The hold ran out before payment or SMS confirmation. */
  EXPIRED: 'EXPIRED',
  /** The order was cancelled. */
  CANCELLED: 'CANCELLED',
} as const;
export type ReleaseReason = (typeof ReleaseReason)[keyof typeof ReleaseReason];

/** Most lines one reservation can have. */
export const MAX_RESERVATION_LINES = 50;
