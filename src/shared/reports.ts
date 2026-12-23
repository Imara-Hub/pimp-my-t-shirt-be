/** Order-level groups: every money column applies. */
export const SalesGroup = {
  DAY: 'DAY',
  CHANNEL: 'CHANNEL',
  PAYMENT_METHOD: 'PAYMENT_METHOD',
  ZONE: 'ZONE',
} as const;
export type SalesGroup = (typeof SalesGroup)[keyof typeof SalesGroup];

/** Line-level groups: units and item revenue (order discounts and fees are not split per line). */
export const ItemGroup = {
  PRODUCT: 'PRODUCT',
  SIZE: 'SIZE',
  COLOUR: 'COLOUR',
} as const;
export type ItemGroup = (typeof ItemGroup)[keyof typeof ItemGroup];

export const ReportCsv = {
  SALES_BY_DAY: 'SALES_BY_DAY',
  SALES_BY_CHANNEL: 'SALES_BY_CHANNEL',
  SALES_BY_PAYMENT_METHOD: 'SALES_BY_PAYMENT_METHOD',
  SALES_BY_ZONE: 'SALES_BY_ZONE',
  SALES_BY_PRODUCT: 'SALES_BY_PRODUCT',
  SALES_BY_SIZE: 'SALES_BY_SIZE',
  SALES_BY_COLOUR: 'SALES_BY_COLOUR',
  LIVE_SESSIONS: 'LIVE_SESSIONS',
  STOCK_VALUE: 'STOCK_VALUE',
} as const;
export type ReportCsv = (typeof ReportCsv)[keyof typeof ReportCsv];

/** Longest period one report covers. */
export const MAX_REPORT_DAYS = 366;
/** Group key for pickup orders in the zone report. */
export const PICKUP_KEY = 'PICKUP';
