import { z } from 'zod';
import { AppError } from '../../graphql/errors.js';
import { hashPassword, passwordProblem } from '../../lib/password.js';
import { parseInput } from '../../lib/validate.js';
import { ErrorCode } from '../../shared/error-codes.js';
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

const ownerExists = () =>
  new AppError(ErrorCode.OWNER_EXISTS, 'The shop owner already signed up. Log in instead.');

/** Whether the one-time owner sign-up can still be used (no OWNER yet). */
export async function ownerSignUpOpen(): Promise<boolean> {
  return !(await StaffModel.exists({ role: StaffRole.OWNER }));
}

/**
 * The one-time owner sign-up from the dashboard: creates the first OWNER, only while there is none.
 * Two sign-ups at once: both write the same setup marker in their transaction, so one retries, sees
 * the new OWNER and gets OWNER_EXISTS. Never usable again, even after every OWNER is gone.
 */
export async function signUpFirstOwner(raw: unknown): Promise<StaffRecord> {
  const input = parseInput(SeedOwnerInput, raw);
  if (!(await ownerSignUpOpen())) throw ownerExists();
  return insertStaffAudited(
    SYSTEM_ACTOR,
    {
      email: input.email,
      name: input.name,
      role: StaffRole.OWNER,
      passwordHash: await hashPassword(input.password),
      mustChangePassword: false,
    },
    async (session) => {
      if (await StaffModel.exists({ role: StaffRole.OWNER }).session(session)) throw ownerExists();
      const used = await StaffModel.db
        .collection<{ _id: string; at: Date }>('setup')
        .findOneAndUpdate(
          { _id: 'owner_signup' },
          { $setOnInsert: { at: new Date() } },
          { upsert: true, session, returnDocument: 'before' },
        );
      if (used) throw ownerExists();
    },
  );
}
