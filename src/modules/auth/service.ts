import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { ClientSession, QueryFilter, Types } from 'mongoose';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import type { StaffPrincipal } from '../../graphql/context.js';
import { AppError } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import {
  hashPassword,
  passwordProblem,
  verifyAgainstDummy,
  verifyPassword,
} from '../../lib/password.js';
import { AttemptLimiter } from '../../lib/rate-limit.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput } from '../../lib/validate.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { StaffStatus } from '../../shared/roles.js';
import { isObjectIdHex, zEmail } from '../../shared/schemas.js';
import { recordAudit, type Actor } from '../audit/service.js';
import {
  STAFF_ENTITY,
  StaffModel,
  toStaffRecord,
  type StaffDoc,
  type StaffRecord,
} from '../staff/model.js';
import { signUpFirstOwner } from '../staff/seed.js';
import { RefreshSessionModel, RevokeReason, type RefreshSessionDoc } from './model.js';
import { hashRefreshToken, newRefreshToken, signAccessToken, verifyAccessToken } from './tokens.js';

const DAY_MS = 86_400_000;

/** 5 failed logins per email and 20 per IP in 15 minutes; 5 wrong current passwords per staff member. */
export const loginLimits = {
  byEmail: new AttemptLimiter('login_email', 5, 15 * 60),
  byIp: new AttemptLimiter('login_ip', 20, 15 * 60),
  changePassword: new AttemptLimiter('change_password', 5, 15 * 60),
  /** Owner sign-up attempts per IP in 15 minutes (a wrong setup token counts). */
  ownerSignUp: new AttemptLimiter('owner_signup_ip', 10, 15 * 60),
};

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
}

/** What a login, refresh or password change hands back: the resolver puts the refresh token in the cookie. */
export interface IssuedSession {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  refreshTokenExpiresAt: Date;
  staff: StaffRecord;
}

const LoginInput = z.object({
  email: zEmail,
  password: z.string().min(1).max(200),
});

const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().max(200),
});

const refreshTokenInvalid = () =>
  new AppError(ErrorCode.REFRESH_TOKEN_INVALID, 'Please log in again');

/** Refresh tokens are 43 characters; anything empty or huge is not worth a database lookup. */
const isPlausibleToken = (raw: string | null): raw is string => !!raw && raw.length <= 200;

/** Revokes every still-active refresh token that matches `filter`. */
async function revokeSessions(
  filter: QueryFilter<RefreshSessionDoc>,
  reason: RevokeReason,
  session?: ClientSession,
): Promise<void> {
  await RefreshSessionModel.updateMany(
    { ...filter, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } },
    session ? { session } : {},
  );
}

async function startSession(
  staff: StaffRecord,
  meta: ClientMeta,
  options: { familyId?: string; familyExpiresAt?: Date; session?: ClientSession } = {},
): Promise<IssuedSession> {
  const env = getEnv();
  const now = Date.now();
  const familyExpiresAt =
    options.familyExpiresAt ?? new Date(now + env.SESSION_MAX_AGE_DAYS * DAY_MS);
  const expiresAt = new Date(
    Math.min(now + env.REFRESH_TOKEN_TTL_DAYS * DAY_MS, familyExpiresAt.getTime()),
  );
  const refreshToken = newRefreshToken();

  await RefreshSessionModel.create(
    [
      {
        staffId: staff._id,
        familyId: options.familyId ?? randomUUID(),
        tokenHash: hashRefreshToken(refreshToken),
        expiresAt,
        familyExpiresAt,
        userAgent: meta.userAgent?.slice(0, 300) ?? null,
      },
    ],
    options.session ? { session: options.session } : {},
  );

  const access = await signAccessToken(staff._id.toString(), staff.tokenVersion);
  return {
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    staff,
  };
}

export async function login(rawInput: unknown, meta: ClientMeta): Promise<IssuedSession> {
  const input = parseInput(LoginInput, rawInput);
  const ipKey = meta.ip ?? 'unknown-ip';

  // Counted before the password check with one atomic increment each, so parallel guesses
  // cannot get past the limit.
  await loginLimits.byIp.hit(ipKey);
  await loginLimits.byEmail.hit(input.email);

  const staff = await StaffModel.findOne({ email: input.email })
    .select('+passwordHash')
    .lean<StaffDoc>();
  const passwordOk = staff
    ? await verifyPassword(input.password, staff.passwordHash)
    : await verifyAgainstDummy(input.password);

  if (!staff || !passwordOk) {
    throw new AppError(ErrorCode.INVALID_CREDENTIALS, 'Wrong email or password');
  }
  // The right password: this attempt is not a failure.
  await loginLimits.byEmail.reset(input.email);
  await loginLimits.byIp.forgive(ipKey);
  if (staff.status !== StaffStatus.ACTIVE) {
    throw new AppError(ErrorCode.ACCOUNT_DISABLED, 'This account is disabled');
  }

  const lastLoginAt = new Date();
  await StaffModel.updateOne({ _id: staff._id }, { $set: { lastLoginAt } });
  logger.info({ staffId: staff._id.toString() }, 'staff logged in');
  return startSession({ ...toStaffRecord(staff), lastLoginAt }, meta);
}

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The server's SETUP_TOKEN must match when set; production without one keeps the sign-up closed. */
export function setupTokenAccepted(
  env: { NODE_ENV: string; SETUP_TOKEN?: string | undefined },
  given: string | null,
): boolean {
  if (env.SETUP_TOKEN) return sameSecret(given ?? '', env.SETUP_TOKEN);
  return env.NODE_ENV !== 'production';
}

/**
 * One-time owner sign-up, logged in at once like login. Needs SETUP_TOKEN when the server has one;
 * in production it is closed without one. Refused for good once an OWNER exists (OWNER_EXISTS).
 */
export async function signUpOwner(rawInput: unknown, meta: ClientMeta): Promise<IssuedSession> {
  const { setupToken, ...fields } = parseInput(
    z.object({ setupToken: z.string().max(200).nullish() }).loose(),
    rawInput,
  );
  await loginLimits.ownerSignUp.hit(meta.ip ?? 'unknown-ip');
  if (!setupTokenAccepted(getEnv(), setupToken ?? null)) {
    throw new AppError(ErrorCode.SETUP_TOKEN_INVALID, 'A valid setup token is needed');
  }
  const owner = await signUpFirstOwner(fields);
  const lastLoginAt = new Date();
  await StaffModel.updateOne({ _id: owner._id }, { $set: { lastLoginAt } });
  logger.info({ staffId: owner._id.toString() }, 'shop owner signed up');
  return startSession({ ...owner, lastLoginAt }, meta);
}

type RefreshOutcome =
  | { kind: 'ok'; session: IssuedSession }
  | { kind: 'reused'; familyId: string; staffId: Types.ObjectId }
  | { kind: 'invalid' };

/**
 * Exchanges a refresh token for a new one (rotation). Each token works once: the consume step is a
 * single conditional update, so two parallel calls cannot both succeed. Presenting an already-rotated
 * token again means it was copied, so the whole family is revoked (REFRESH_TOKEN_REUSED).
 */
export async function refresh(rawToken: string | null, meta: ClientMeta): Promise<IssuedSession> {
  if (!isPlausibleToken(rawToken)) throw refreshTokenInvalid();
  const tokenHash = hashRefreshToken(rawToken);

  const outcome = await withTransaction<RefreshOutcome>(async (session) => {
    const now = new Date();
    const consumed = await RefreshSessionModel.findOneAndUpdate(
      { tokenHash, revokedAt: null, expiresAt: { $gt: now }, familyExpiresAt: { $gt: now } },
      { $set: { revokedAt: now, revokedReason: RevokeReason.ROTATED } },
      { session },
    ).lean();

    if (!consumed) {
      const existing = await RefreshSessionModel.findOne({ tokenHash }, null, { session }).lean();
      if (existing?.revokedReason === RevokeReason.ROTATED) {
        return { kind: 'reused', familyId: existing.familyId, staffId: existing.staffId };
      }
      return { kind: 'invalid' };
    }

    const staff = await StaffModel.findById(consumed.staffId, null, {
      session,
    }).lean<StaffRecord>();
    // Throwing aborts the transaction, so the token is not left marked ROTATED (the next try
    // would otherwise look like reuse).
    if (!staff || staff.status !== StaffStatus.ACTIVE) throw refreshTokenInvalid();

    const issued = await startSession(staff, meta, {
      familyId: consumed.familyId,
      familyExpiresAt: consumed.familyExpiresAt,
      session,
    });
    return { kind: 'ok', session: issued };
  });

  if (outcome.kind === 'ok') return outcome.session;

  if (outcome.kind === 'reused') {
    await revokeSessions({ familyId: outcome.familyId }, RevokeReason.REUSE_DETECTED);
    logger.warn(
      { staffId: outcome.staffId.toString(), familyId: outcome.familyId },
      'refresh token reuse detected; login ended',
    );
    throw new AppError(
      ErrorCode.REFRESH_TOKEN_REUSED,
      'This login was ended for safety. Please log in again.',
    );
  }
  throw refreshTokenInvalid();
}

/** Ends the login the refresh token belongs to (its whole family). Always succeeds. */
export async function logout(rawToken: string | null): Promise<void> {
  if (!isPlausibleToken(rawToken)) return;
  const current = await RefreshSessionModel.findOne({
    tokenHash: hashRefreshToken(rawToken),
  }).lean();
  if (current) await revokeSessions({ familyId: current.familyId }, RevokeReason.LOGOUT);
}

/** Revokes every refresh token of a staff member (disable, password change, password reset). */
export async function revokeAllSessions(
  staffId: Types.ObjectId,
  reason: RevokeReason,
  session?: ClientSession,
): Promise<void> {
  await revokeSessions({ staffId }, reason, session);
}

/**
 * Changes the caller's own password. Ends every other login (tokenVersion bump + all refresh tokens
 * revoked) and returns a fresh session for this one.
 */
export async function changePassword(
  actor: Extract<Actor, { type: 'STAFF' }>,
  rawInput: unknown,
  meta: ClientMeta,
): Promise<IssuedSession> {
  const input = parseInput(ChangePasswordInput, rawInput);
  const { staffId } = actor;

  const staff = await StaffModel.findById(staffId).select('+passwordHash').lean<StaffDoc>();
  if (!staff || staff.status !== StaffStatus.ACTIVE) {
    throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
  }

  await loginLimits.changePassword.hit(staffId);
  if (!(await verifyPassword(input.currentPassword, staff.passwordHash))) {
    throw new AppError(ErrorCode.INVALID_CREDENTIALS, 'Current password is wrong');
  }
  await loginLimits.changePassword.reset(staffId);

  const problem = passwordProblem(input.newPassword);
  if (problem) throw new AppError(ErrorCode.WEAK_PASSWORD, `New password ${problem}`);
  if (await verifyPassword(input.newPassword, staff.passwordHash)) {
    throw new AppError(
      ErrorCode.WEAK_PASSWORD,
      'New password must be different from the current one',
    );
  }
  const passwordHash = await hashPassword(input.newPassword);

  const issued = await withTransaction(async (session) => {
    const updated = await StaffModel.findOneAndUpdate(
      { _id: staff._id, status: StaffStatus.ACTIVE },
      {
        $set: { passwordHash, mustChangePassword: false, passwordChangedAt: new Date() },
        $inc: { tokenVersion: 1 },
      },
      { session, returnDocument: 'after' },
    ).lean<StaffRecord>();
    if (!updated) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
    await revokeAllSessions(updated._id, RevokeReason.PASSWORD_CHANGED, session);
    await recordAudit(
      {
        actor,
        action: 'staff.password_change',
        entityType: STAFF_ENTITY,
        entityId: updated._id,
        before: { mustChangePassword: staff.mustChangePassword },
        after: { mustChangePassword: false },
      },
      session,
    );
    return startSession(updated, meta, { session });
  });
  logger.info({ staffId }, 'staff changed password');
  return issued;
}

export type PrincipalResult =
  | { principal: StaffPrincipal; error: null }
  | { principal: null; error: 'TOKEN_EXPIRED' | 'INVALID_TOKEN' | null };

/**
 * Turns an Authorization header into the logged-in staff member. The staff record is read on every
 * request, so disabling an account or changing a role takes effect immediately.
 */
export async function resolvePrincipal(authorization: string | null): Promise<PrincipalResult> {
  const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization.trim()) : null;
  if (!match?.[1]) return { principal: null, error: null };

  const verified = await verifyAccessToken(match[1]);
  if (!verified.ok) {
    return {
      principal: null,
      error: verified.reason === 'expired' ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN',
    };
  }
  if (!isObjectIdHex(verified.staffId)) return { principal: null, error: 'INVALID_TOKEN' };

  const staff = await StaffModel.findById(verified.staffId)
    .select('role status tokenVersion mustChangePassword')
    .lean<Pick<StaffRecord, '_id' | 'role' | 'status' | 'tokenVersion' | 'mustChangePassword'>>();
  if (
    !staff ||
    staff.status !== StaffStatus.ACTIVE ||
    staff.tokenVersion !== verified.tokenVersion
  ) {
    return { principal: null, error: 'INVALID_TOKEN' };
  }
  return {
    principal: {
      id: staff._id.toString(),
      role: staff.role,
      mustChangePassword: staff.mustChangePassword,
    },
    error: null,
  };
}
