import { z } from 'zod';

/**
 * Tanzanian phone numbers. A national number is 9 digits after +255; mobiles start with 6 or 7
 * (e.g. +255712345678), landlines with 2 (e.g. +255222123456).
 *
 * Accepted forms: +255712345678, 255712345678, 0712345678, 712345678, with spaces, dashes, dots or
 * brackets anywhere, and the common slip +255 0712...
 */
const TZ_NATIONAL = /^[2-7]\d{8}$/;
const TZ_MOBILE = /^\+255[67]\d{8}$/;
const E164 = /^\+[1-9]\d{7,14}$/;

const compact = (raw: string) => raw.trim().replace(/[\s\-.()]/g, '');

/** Any Tanzanian number in E.164, or null if it is not one. */
export function normalizeTzPhone(raw: string): string | null {
  let digits = compact(raw);
  if (digits.startsWith('+255')) digits = digits.slice(4);
  else if (digits.startsWith('00255')) digits = digits.slice(5);
  else if (digits.startsWith('255') && digits.length >= 12) digits = digits.slice(3);
  if (digits.length === 10 && digits.startsWith('0')) digits = digits.slice(1);
  if (!/^\d+$/.test(digits) || !TZ_NATIONAL.test(digits)) return null;
  return `+255${digits}`;
}

/** A Tanzanian mobile number (can receive SMS) in E.164, or null. */
/** True when `raw` is a Tanzanian mobile number that is `stored` (E.164) in any common form. */
export function isSameMobile(stored: string, raw: unknown): boolean {
  return typeof raw === 'string' && normalizeTzMobile(raw) === stored;
}

export function normalizeTzMobile(raw: string): string | null {
  const phone = normalizeTzPhone(raw);
  return phone && TZ_MOBILE.test(phone) ? phone : null;
}

/** For logs and messages (rule 12): +255 7** *** 678. Never log a full number. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 6) return '***';
  if (phone.startsWith('+255') && digits.length === 12) {
    return `+255 ${digits[3]}** *** ${digits.slice(-3)}`;
  }
  return `+${digits.slice(0, 3)} *** ${digits.slice(-3)}`;
}

/** A zod string that `normalize` turns into E.164, or refuses with `message`. */
const phoneSchema = (normalize: (raw: string) => string | null, message: string) =>
  z
    .string()
    .max(30)
    .transform((v, ctx) => {
      const phone = normalize(v);
      if (phone) return phone;
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    });

/** A customer's phone: a Tanzanian mobile in any local form, stored as E.164. */
export const zTzMobile = phoneSchema(
  normalizeTzMobile,
  'must be a Tanzanian mobile number, e.g. 0712 345 678',
);

/** Any Tanzanian number in a local form, or a foreign number in E.164. */
function normalizeContactPhone(raw: string): string | null {
  const tz = normalizeTzPhone(raw);
  if (tz) return tz;
  const intl = compact(raw);
  return E164.test(intl) && !intl.startsWith('+255') ? intl : null;
}

/** A shop contact number: any Tanzanian number in a local form, or any number in E.164. */
export const zContactPhone = phoneSchema(
  normalizeContactPhone,
  'must be a phone number, e.g. 0712 345 678 or +254712345678',
);
