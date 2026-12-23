/** TikTok live session statuses (Feature 14). Only one session can be LIVE at a time. */
export const LiveSessionStatus = {
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  LIVE: 'LIVE',
  ENDED: 'ENDED',
} as const;
export type LiveSessionStatus = (typeof LiveSessionStatus)[keyof typeof LiveSessionStatus];

/** Every allowed status change (rule 9). ENDED is final; a draft or scheduled session can be dropped. */
export const LIVE_SESSION_TRANSITIONS: Readonly<
  Record<LiveSessionStatus, readonly LiveSessionStatus[]>
> = {
  DRAFT: ['SCHEDULED', 'LIVE', 'ENDED'],
  SCHEDULED: ['DRAFT', 'LIVE', 'ENDED'],
  LIVE: ['ENDED'],
  ENDED: [],
};

/** A session sells 1 or 2 products. */
export const MAX_LIVE_PRODUCTS = 2;
/** Length of the short code in `/l/{code}`. */
export const LIVE_CODE_LENGTH = 6;
/** Opening a live link (counted as a visit): per IP per window. */
export const LIVE_VISITS_PER_IP = 600;
export const LIVE_LIMIT_WINDOW_SECONDS = 600;
