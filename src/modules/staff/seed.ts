import { z } from 'zod';
import { hashPassword, passwordProblem } from '../../lib/password.js';
import { parseInput } from '../../lib/validate.js';
import { StaffRole } from '../../shared/roles.js';
import { zEmail } from '../../shared/schemas.js';
import { SYSTEM_ACTOR } from '../audit/service.js';
import { StaffModel, type StaffRecord } from './model.js';
import { insertStaffAudited } from './service.js';

const SeedOwnerInput = z.object({
  email: zEmail,
  name: z.string().trim().min(1).max(100),
  password: z.string().superRefine((value, ctx) => {
    const problem = passwordProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  }),
});

export type SeedOwnerResult = { created: true; owner: StaffRecord } | { created: false };

/** Creates the first OWNER (audited as a SYSTEM action). Does nothing if any OWNER already exists. */
export async function seedOwner(raw: unknown): Promise<SeedOwnerResult> {
  const input = parseInput(SeedOwnerInput, raw);
  if (await StaffModel.exists({ role: StaffRole.OWNER })) return { created: false };
  const owner = await insertStaffAudited(SYSTEM_ACTOR, {
    email: input.email,
    name: input.name,
    role: StaffRole.OWNER,
    passwordHash: await hashPassword(input.password),
    mustChangePassword: false,
  });
  return { created: true, owner };
}
