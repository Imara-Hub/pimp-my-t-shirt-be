import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { afterCursorFilter, toConnection, type Connection } from '../../lib/pagination.js';
import { parseInput } from '../../lib/validate.js';
import type { StaffRole } from '../../shared/roles.js';
import { zObjectId, zPageArgs } from '../../shared/schemas.js';
import { AuditActorType, AuditEntryModel, type AuditEntryRecord } from './model.js';

/** Who is making a change. Staff actions come from the request; SYSTEM is for scripts (seed-owner). */
export type Actor =
  | { type: 'STAFF'; staffId: string; role: StaffRole; requestId: string | null }
  | { type: 'SYSTEM'; requestId?: null };

export const SYSTEM_ACTOR: Actor = { type: 'SYSTEM' };

/** Fields that never go into the audit log. */
const NEVER_AUDITED = new Set([
  'passwordHash',
  'tokenVersion',
  '__v',
  '_id',
  'createdAt',
  'updatedAt',
]);

/** Turns a document into plain JSON values (dates as ISO strings, ids as hex) without secret fields. */
export function auditSnapshot(value: object): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (!NEVER_AUDITED.has(key) && v !== undefined) out[key] = toPlain(v);
  }
  return out;
}

function toPlain(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return value.toHexString();
  if (Array.isArray(value)) return value.map(toPlain);
  if (value && typeof value === 'object') return auditSnapshot(value);
  return value;
}

function flatten(value: Record<string, unknown>, prefix = '', out: Record<string, unknown> = {}) {
  for (const [key, v] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (v && typeof v === 'object' && !Array.isArray(v))
      flatten(v as Record<string, unknown>, path, out);
    else out[path] = v ?? null;
  }
  return out;
}

/** Only the fields that differ, as dot paths: { before: { "contacts.phone": "+255..." }, after: {...} }. */
export function auditDiff(
  before: object,
  after: object,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const a = flatten(auditSnapshot(before));
  const b = flatten(auditSnapshot(after));
  const changed = { before: {} as Record<string, unknown>, after: {} as Record<string, unknown> };
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (JSON.stringify(a[path] ?? null) !== JSON.stringify(b[path] ?? null)) {
      changed.before[path] = a[path] ?? null;
      changed.after[path] = b[path] ?? null;
    }
  }
  return changed;
}

export interface AuditInput {
  actor: Actor;
  action: string;
  entityType: string;
  entityId: string | Types.ObjectId;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

/** Who made a change, as stored on audit entries and stock movements. */
export function actorColumns(actor: Actor): {
  actorType: AuditActorType;
  actorId: Types.ObjectId | null;
  actorRole: StaffRole | null;
  requestId: string | null;
} {
  const staff = actor.type === 'STAFF';
  return {
    actorType: staff ? AuditActorType.STAFF : AuditActorType.SYSTEM,
    actorId: staff ? new Types.ObjectId(actor.staffId) : null,
    actorRole: staff ? actor.role : null,
    requestId: actor.requestId ?? null,
  };
}

/**
 * Writes one audit entry. `session` is required: the entry must be saved in the same transaction
 * as the change it describes, so neither can exist without the other.
 */
export async function recordAudit(input: AuditInput, session: ClientSession): Promise<void> {
  await AuditEntryModel.create(
    [
      {
        action: input.action,
        ...actorColumns(input.actor),
        entityType: input.entityType,
        entityId: input.entityId.toString(),
        before: input.before ?? null,
        after: input.after ?? null,
      },
    ],
    { session },
  );
}

/** Records an update with only the changed fields; writes nothing when nothing changed. */
export async function recordChange(
  input: Omit<AuditInput, 'before' | 'after'> & { before: object; after: object },
  session: ClientSession,
): Promise<void> {
  const diff = auditDiff(input.before, input.after);
  if (Object.keys(diff.after).length === 0) return;
  await recordAudit({ ...input, before: diff.before, after: diff.after }, session);
}

const ListAuditArgs = zPageArgs.extend({
  entityType: z.string().trim().min(1).max(50).nullish(),
  entityId: z.string().trim().min(1).max(100).nullish(),
  actorId: zObjectId.nullish(),
  action: z.string().trim().min(1).max(100).nullish(),
  from: z.date().nullish(),
  to: z.date().nullish(),
});

/** Newest first, cursor pagination, optional filters. */
export async function listAudit(rawArgs: unknown): Promise<Connection<AuditEntryRecord>> {
  const args = parseInput(ListAuditArgs, rawArgs);
  const filter: Record<string, unknown> = afterCursorFilter(args.after);
  if (args.entityType) filter.entityType = args.entityType;
  if (args.entityId) filter.entityId = args.entityId;
  if (args.actorId) filter.actorId = new Types.ObjectId(args.actorId);
  if (args.action) filter.action = args.action;
  if (args.from || args.to) {
    filter.createdAt = {
      ...(args.from ? { $gte: args.from } : {}),
      ...(args.to ? { $lt: args.to } : {}),
    };
  }

  const rows = await AuditEntryModel.find(filter)
    .sort({ _id: -1 })
    .limit(args.first + 1)
    .lean<AuditEntryRecord[]>();
  return toConnection(rows, args.first);
}
