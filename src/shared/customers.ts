/** Phone confirmation limits (Feature 7). */
export const CODE_LENGTH = 6;
export const CODE_TTL_MINUTES = 5;
/** Wrong codes allowed per code; then the buyer must ask for a new one. */
export const MAX_CODE_ATTEMPTS = 5;
/** New codes allowed after the first one. */
export const MAX_RESENDS = 3;
export const RESEND_COOLDOWN_SECONDS = 60;
/** Codes one phone number can receive per hour, across all confirmations. */
export const MAX_CODES_PER_PHONE_PER_HOUR = 5;

export const PhoneConfirmationStatus = {
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  /** Too many wrong codes; a new code unlocks it. */
  LOCKED: 'LOCKED',
} as const;
export type PhoneConfirmationStatus =
  (typeof PhoneConfirmationStatus)[keyof typeof PhoneConfirmationStatus];

/** What a phone confirmation is for. Only pay-on-delivery orders need one (Feature 10). */
export const PhoneConfirmationPurpose = { ORDER: 'ORDER' } as const;
export type PhoneConfirmationPurpose =
  (typeof PhoneConfirmationPurpose)[keyof typeof PhoneConfirmationPurpose];
