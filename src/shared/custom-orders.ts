/** Custom DTF order statuses (Feature 15). After PRINTED the shirts go on through the normal order. */
export const CustomOrderStatus = {
  SUBMITTED: 'SUBMITTED',
  QUOTED: 'QUOTED',
  CHANGES_REQUESTED: 'CHANGES_REQUESTED',
  APPROVED: 'APPROVED',
  IN_PRINTING: 'IN_PRINTING',
  PRINTED: 'PRINTED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
} as const;
export type CustomOrderStatus = (typeof CustomOrderStatus)[keyof typeof CustomOrderStatus];

/**
 * Every allowed change (rule 9). A new quote moves QUOTED or APPROVED back to QUOTED (the approval
 * is cancelled). IN_PRINTING needs the approval and the deposit (checked by the service). Once the
 * order exists, cancelling goes through the order (cancelOrder) and comes back here.
 */
export const CUSTOM_ORDER_TRANSITIONS: Readonly<
  Record<CustomOrderStatus, readonly CustomOrderStatus[]>
> = {
  SUBMITTED: ['QUOTED', 'REJECTED', 'CANCELLED'],
  QUOTED: ['QUOTED', 'APPROVED', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED'],
  CHANGES_REQUESTED: ['QUOTED', 'REJECTED', 'CANCELLED'],
  APPROVED: ['QUOTED', 'IN_PRINTING', 'CANCELLED'],
  IN_PRINTING: ['PRINTED', 'CANCELLED'],
  PRINTED: ['CANCELLED'],
  REJECTED: [],
  CANCELLED: [],
};

export const PrintPosition = {
  FRONT: 'FRONT',
  BACK: 'BACK',
  LEFT_CHEST: 'LEFT_CHEST',
  RIGHT_CHEST: 'RIGHT_CHEST',
  LEFT_SLEEVE: 'LEFT_SLEEVE',
  RIGHT_SLEEVE: 'RIGHT_SLEEVE',
} as const;
export type PrintPosition = (typeof PrintPosition)[keyof typeof PrintPosition];

/** DTF transfer sizes. */
export const PrintSize = { A6: 'A6', A5: 'A5', A4: 'A4', A3: 'A3' } as const;
export type PrintSize = (typeof PrintSize)[keyof typeof PrintSize];

/** How much the buyer pays online after approving: everything, or the deposit (balance at handover). */
export const PayChoice = { FULL: 'FULL', DEPOSIT: 'DEPOSIT' } as const;
export type PayChoice = (typeof PayChoice)[keyof typeof PayChoice];

/**
 * Whether the buyer has paid (deposit or full). From then on the money, the balance and any refund
 * are on the order (Order.paymentStatus), never here.
 */
export const CustomPaymentStatus = {
  UNPAID: 'UNPAID',
  PAID_TO_ORDER: 'PAID_TO_ORDER',
} as const;
export type CustomPaymentStatus = (typeof CustomPaymentStatus)[keyof typeof CustomPaymentStatus];

/** Most shirts in one custom order; most prints per shirt. */
export const MAX_CUSTOM_UNITS = 500;
export const MAX_PRINTS = 4;
/** A quote can be approved for this many days unless staff set another expiry. */
export const DEFAULT_QUOTE_DAYS = 7;
export const MAX_QUOTE_DAYS = 60;
/** Per IP per window: submissions, and buyer actions (track, approve, pay, request changes). */
export const CUSTOM_SUBMITS_PER_IP = 20;
export const CUSTOM_ACTIONS_PER_IP = 120;
export const CUSTOM_LIMIT_WINDOW_SECONDS = 600;
/** Lifetime of the buyer's signed link to the preview. */
export const PREVIEW_LINK_SECONDS = 10 * 60;
