import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError, notFound } from '../../graphql/errors.js';
import { touchLock } from '../../lib/locks.js';
import { logger } from '../../lib/logger.js';
import { isDuplicateKeyError } from '../../lib/mongo-errors.js';
import { generateTemporaryPassword, hashPassword } from '../../lib/password.js';
import { afterCursorFilter, toConnection, type Connection } from '../../lib/pagination.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { StaffRole, StaffStatus } from '../../shared/roles.js';
import { zEmail, zPageArgs, zStaffRole, zStaffStatus } from '../../shared/schemas.js';
import { auditSnapshot, recordAudit, recordChange, type Actor } from '../audit/service.js';
import { RevokeReason } from '../auth/model.js';
import { revokeAllSessions } from '../auth/service.js';
import { OWNERS_LOCK, STAFF_ENTITY, StaffModel, toStaffRecord, type StaffRecord } from './model.js';

const CreateStaffInput = z.object({
  email: zEmail,
  name: z.string().trim().min(1).max(100),
  role: zStaffRole,
});

const ListStaffArgs = zPageArgs.extend({
  role: zStaffRole.nullish(),
  status: zStaffStatus.nullish(),
});

export interface StaffWithTemporaryPassword {
  staff: StaffRecord;
  temporaryPassword: string;
}

const staffNotFound = () => notFound('Staff member');

const logActor = (actor: Actor) => (actor.type === 'STAFF' ? actor.staffId : 'system');

export async function listStaff(rawArgs: unknown): Promise<Connection<StaffRecord>> {
  const args = parseInput(ListStaffArgs, rawArgs);
  const filter: Record<string, unknown> = afterCursorFilter(args.after);
  if (args.role) filter.role = args.role;
  if (args.status) filter.status = args.status;
  const rows = await StaffModel.find(filter)
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<StaffRecord[]>();
  return toConnection(rows, args.first);
}

export async function getStaff(id: unknown): Promise<StaffRecord | null> {
  return StaffModel.findById(toObjectId(id)).lean<StaffRecord>();
}

/**
 * Inserts a staff member and its "staff.create" audit entry in one transaction. Used by createStaff
 * and by seed-owner (with the SYSTEM actor).
 */
export async function insertStaffAudited(
  actor: Actor,
  fields: Pick<StaffRecord, 'email' | 'name' | 'role' | 'mustChangePassword'> & {
    passwordHash: string;
  },
  /** Runs first in the same transaction (the owner sign-up checks there is no OWNER yet). */
  before?: (session: ClientSession) => Promise<void>,
): Promise<StaffRecord> {
  try {
    return await withTransaction(async (session) => {
      if (before) await before(session);
      const [created] = await StaffModel.create(
        [
          {
            ...fields,
            createdBy: actor.type === 'STAFF' ? new Types.ObjectId(actor.staffId) : null,
          },
        ],
        { session },
      );
      const staff = toStaffRecord(created!);
      await recordAudit(
        {
          actor,
          action: 'staff.create',
          entityType: STAFF_ENTITY,
          entityId: staff._id,
          after: auditSnapshot(staff),
        },
        session,
      );
      return staff;
    });
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw new AppError(ErrorCode.EMAIL_TAKEN, 'A staff member with this email already exists');
    }
    throw err;
  }
}

/** OWNER creates an account. The temporary password is returned once and must be changed at first login. */
export async function createStaff(
  actor: Actor,
  rawInput: unknown,
): Promise<StaffWithTemporaryPassword> {
  const input = parseInput(CreateStaffInput, rawInput);
  const temporaryPassword = generateTemporaryPassword();
  const staff = await insertStaffAudited(actor, {
    ...input,
    passwordHash: await hashPassword(temporaryPassword),
    mustChangePassword: true,
  });
  logger.info(
    { actorId: logActor(actor), staffId: staff._id.toString(), role: staff.role },
    'staff created',
  );
  return { staff, temporaryPassword };
}

/** Throws LAST_OWNER when the transaction's changes would leave no active OWNER. */
async function assertAnActiveOwnerRemains(session: ClientSession): Promise<void> {
  const owners = await StaffModel.countDocuments(
    { role: StaffRole.OWNER, status: StaffStatus.ACTIVE },
    { session },
  );
  if (owners === 0) {
    throw new AppError(ErrorCode.LAST_OWNER, 'There must always be at least one active OWNER');
  }
}

interface StaffUpdate {
  action: string;
  update: Record<string, unknown>;
  /** Holds the owners lock and checks an active OWNER remains (role and status changes). */
  guardOwners?: boolean;
  revokeReason?: RevokeReason;
}

/**
 * Updates one staff member and writes the audit entry in the same transaction. With guardOwners,
 * the owners lock makes two OWNERs disabling or demoting each other at once unable to both succeed.
 */
async function updateStaffAudited(
  actor: Actor,
  id: Types.ObjectId,
  change: StaffUpdate,
): Promise<StaffRecord> {
  return withTransaction(async (session) => {
    if (change.guardOwners) await touchLock(OWNERS_LOCK, session);
    const before = await StaffModel.findById(id, null, { session }).lean<StaffRecord>();
    if (!before) throw staffNotFound();
    const after = await StaffModel.findOneAndUpdate({ _id: id }, change.update, {
      session,
      returnDocument: 'after',
    }).lean<StaffRecord>();
    if (!after) throw staffNotFound();
    if (change.guardOwners) await assertAnActiveOwnerRemains(session);
    if (change.revokeReason) await revokeAllSessions(id, change.revokeReason, session);
    await recordChange(
      { actor, action: change.action, entityType: STAFF_ENTITY, entityId: id, before, after },
      session,
    );
    return after;
  });
}

export async function updateStaffRole(
  actor: Actor,
  id: unknown,
  role: unknown,
): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const newRole = parseInput(z.object({ role: zStaffRole }), { role }).role;
  const updated = await updateStaffAudited(actor, staffId, {
    action: 'staff.role_change',
    update: { $set: { role: newRole } },
    guardOwners: true,
  });
  logger.info(
    { actorId: logActor(actor), staffId: staffId.toString(), role: newRole },
    'staff role changed',
  );
  return updated;
}

/** Disables an account and ends all its sessions immediately. */
export async function disableStaff(actor: Actor, id: unknown): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const updated = await updateStaffAudited(actor, staffId, {
    action: 'staff.disable',
    update: { $set: { status: StaffStatus.DISABLED }, $inc: { tokenVersion: 1 } },
    guardOwners: true,
    revokeReason: RevokeReason.STAFF_DISABLED,
  });
  logger.info({ actorId: logActor(actor), staffId: staffId.toString() }, 'staff disabled');
  return updated;
}

export async function enableStaff(actor: Actor, id: unknown): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const updated = await updateStaffAudited(actor, staffId, {
    action: 'staff.enable',
    update: { $set: { status: StaffStatus.ACTIVE } },
  });
  logger.info({ actorId: logActor(actor), staffId: staffId.toString() }, 'staff enabled');
  return updated;
}

/** OWNER issues a new temporary password (forgotten password). Ends all that person's sessions. */
export async function resetStaffPassword(
  actor: Actor,
  id: unknown,
): Promise<StaffWithTemporaryPassword> {
  const staffId = toObjectId(id);
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  const staff = await withTransaction(async (session) => {
    const updated = await StaffModel.findOneAndUpdate(
      { _id: staffId },
      {
        $set: { passwordHash, mustChangePassword: true, passwordChangedAt: new Date() },
        $inc: { tokenVersion: 1 },
      },
      { session, returnDocument: 'after' },
    ).lean<StaffRecord>();
    if (!updated) throw staffNotFound();
    await revokeAllSessions(staffId, RevokeReason.PASSWORD_RESET, session);
    // Always recorded, even if the password was already pending: no password data is stored.
    await recordAudit(
      {
        actor,
        action: 'staff.password_reset',
        entityType: STAFF_ENTITY,
        entityId: staffId,
        after: { mustChangePassword: true },
      },
      session,
    );
    return updated;
  });
  logger.info({ actorId: logActor(actor), staffId: staffId.toString() }, 'staff password reset');
  return { staff, temporaryPassword };
}
