import { z } from 'zod';
import { ALL_STAFF_ROLES, StaffStatus } from './roles.js';

/** Reusable zod schemas for GraphQL inputs. */
export const zEmail = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** True for a 24-character hex MongoDB ObjectId string (the only id form the API accepts). */
export const isObjectIdHex = (value: string): boolean => /^[a-f0-9]{24}$/i.test(value);

export const zObjectId = z.string().refine(isObjectIdHex, { message: 'is not a valid id' });

export const zStaffRole = z.enum(ALL_STAFF_ROLES);
export const zStaffStatus = z.enum([StaffStatus.ACTIVE, StaffStatus.DISABLED]);

export const zPageArgs = z.object({
  first: z.number().int().min(1).max(100).default(20),
  after: z.string().max(200).nullish(),
});

/** Customer-facing text in both languages (rule 16). Swahili is the default language. */
export const zLocalizedText = (maxLength = 200) =>
  z.object({
    sw: z.string().trim().min(1).max(maxLength),
    en: z.string().trim().min(1).max(maxLength),
  });

/** Required plain text, trimmed, at most `max` characters. */
export const zText = (max: number) => z.string().trim().min(1).max(max);

/** A delivery address (the area is required; the rest helps the courier). */
export const zAddress = z
  .object({
    area: z.string().trim().min(2).max(120),
    street: zText(200).nullish(),
    landmark: zText(200).nullish(),
    notes: zText(300).nullish(),
  })
  .strict();

/** Whole Tanzanian shillings (rule 1): an integer, never negative, never a float. */
export const zMoneyTzs = z.number().int().min(0).max(1_000_000_000);

export const zHttpsUrl = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https$/, message: 'must be an https:// link' }));

/** A social media handle, stored without the leading @. */
export const zSocialHandle = z
  .string()
  .trim()
  .transform((v) => v.replace(/^@/, ''))
  .pipe(z.string().regex(/^[A-Za-z0-9._]{1,30}$/, { message: 'is not a valid handle' }));
