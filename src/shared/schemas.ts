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
