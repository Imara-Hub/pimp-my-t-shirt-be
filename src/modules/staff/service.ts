import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../graphql/errors.js';
import { touchLock } from '../../lib/locks.js';
import { logger } from '../../lib/logger.js';
import { generateTemporaryPassword, hashPassword } from '../../lib/password.js';
import { decodeCursor, encodeCursor, type Connection } from '../../lib/pagination.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput } from '../../lib/validate.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { StaffRole, StaffStatus } from '../../shared/roles.js';
import { zEmail, zObjectId, zPageArgs, zStaffRole, zStaffStatus } from '../../shared/schemas.js';
import { RevokeReason } from '../auth/model.js';
import { revokeAllSessions } from '../auth/service.js';
import { OWNERS_LOCK, StaffModel, toStaffRecord, type StaffRecord } from './model.js';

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

function toObjectId(id: unknown, field = 'id'): Types.ObjectId {
  return new Types.ObjectId(parseInput(z.object({ [field]: zObjectId }), { [field]: id })[field]);
}

const notFound = () => new AppError(ErrorCode.NOT_FOUND, 'Staff member not found');

export async function listStaff(rawArgs: unknown): Promise<Connection<StaffRecord>> {
  const args = parseInput(ListStaffArgs, rawArgs);
  const filter: Record<string, unknown> = {};
  if (args.role) filter.role = args.role;
  if (args.status) filter.status = args.status;
  if (args.after) filter._id = { $lt: decodeCursor(args.after) };

  const rows = await StaffModel.find(filter)
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<StaffRecord[]>();
  const page = rows.slice(0, args.first);
  return {
    edges: page.map((node) => ({ cursor: encodeCursor(node._id), node })),
    pageInfo: {
      hasNextPage: rows.length > args.first,
      endCursor: page.length ? encodeCursor(page[page.length - 1]!._id) : null,
    },
  };
}

export async function getStaff(id: unknown): Promise<StaffRecord | null> {
  return StaffModel.findById(toObjectId(id)).lean<StaffRecord>();
}

/** OWNER creates an account. The temporary password is returned once and must be changed at first login. */
export async function createStaff(
  actorId: string,
  rawInput: unknown,
): Promise<StaffWithTemporaryPassword> {
  const input = parseInput(CreateStaffInput, rawInput);
  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  try {
    const [created] = await StaffModel.create([
      {
        ...input,
        passwordHash,
        mustChangePassword: true,
        createdBy: new Types.ObjectId(actorId),
      },
    ]);
    const staff = toStaffRecord(created!);
    logger.info({ actorId, staffId: staff._id.toString(), role: staff.role }, 'staff created');
    return { staff, temporaryPassword };
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw new AppError(ErrorCode.EMAIL_TAKEN, 'A staff member with this email already exists');
    }
    throw err;
  }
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

/**
 * Applies an update to one staff member in a transaction that also holds the owners lock, so two
 * OWNERs disabling or demoting each other at the same moment cannot both succeed.
 */
async function updateGuardingOwners(
  id: Types.ObjectId,
  update: Record<string, unknown>,
  revokeReason?: RevokeReason,
): Promise<StaffRecord> {
  return withTransaction(async (session) => {
    await touchLock(OWNERS_LOCK, session);
    const updated = await StaffModel.findOneAndUpdate({ _id: id }, update, {
      session,
      new: true,
    }).lean<StaffRecord>();
    if (!updated) throw notFound();
    await assertAnActiveOwnerRemains(session);
    if (revokeReason) await revokeAllSessions(id, revokeReason, session);
    return updated;
  });
}

export async function updateStaffRole(
  actorId: string,
  id: unknown,
  role: unknown,
): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const newRole = parseInput(z.object({ role: zStaffRole }), { role }).role;
  const updated = await updateGuardingOwners(staffId, { $set: { role: newRole } });
  logger.info({ actorId, staffId: staffId.toString(), role: newRole }, 'staff role changed');
  return updated;
}

/** Disables an account and ends all its sessions immediately. */
export async function disableStaff(actorId: string, id: unknown): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const updated = await updateGuardingOwners(
    staffId,
    { $set: { status: StaffStatus.DISABLED }, $inc: { tokenVersion: 1 } },
    RevokeReason.STAFF_DISABLED,
  );
  logger.info({ actorId, staffId: staffId.toString() }, 'staff disabled');
  return updated;
}

export async function enableStaff(actorId: string, id: unknown): Promise<StaffRecord> {
  const staffId = toObjectId(id);
  const updated = await StaffModel.findOneAndUpdate(
    { _id: staffId },
    { $set: { status: StaffStatus.ACTIVE } },
    { new: true },
  ).lean<StaffRecord>();
  if (!updated) throw notFound();
  logger.info({ actorId, staffId: staffId.toString() }, 'staff enabled');
  return updated;
}

/** OWNER issues a new temporary password (forgotten password). Ends all that person's sessions. */
export async function resetStaffPassword(
  actorId: string,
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
      { session, new: true },
    ).lean<StaffRecord>();
    if (!updated) throw notFound();
    await revokeAllSessions(staffId, RevokeReason.PASSWORD_RESET, session);
    return updated;
  });
  logger.info({ actorId, staffId: staffId.toString() }, 'staff password reset');
  return { staff, temporaryPassword };
}
