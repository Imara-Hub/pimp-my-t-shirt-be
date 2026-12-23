import { z } from 'zod';
import { hashPassword, passwordProblem } from '../../lib/password.js';
import { parseInput } from '../../lib/validate.js';
import { StaffRole } from '../../shared/roles.js';
import { zEmail } from '../../shared/schemas.js';
import { StaffModel, toStaffRecord, type StaffRecord } from './model.js';

const SeedOwnerInput = z.object({
  email: zEmail,
  name: z.string().trim().min(1).max(100),
  password: z.string().superRefine((value, ctx) => {
    const problem = passwordProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  }),
});

export type SeedOwnerResult = { created: true; owner: StaffRecord } | { created: false };

/** Creates the first OWNER. Does nothing if any OWNER already exists, so it is safe to run again. */
export async function seedOwner(raw: unknown): Promise<SeedOwnerResult> {
  const input = parseInput(SeedOwnerInput, raw);
  if (await StaffModel.exists({ role: StaffRole.OWNER })) return { created: false };
  const [created] = await StaffModel.create([
    {
      email: input.email,
      name: input.name,
      role: StaffRole.OWNER,
      passwordHash: await hashPassword(input.password),
      mustChangePassword: false,
    },
  ]);
  return { created: true, owner: toStaffRecord(created!) };
}
