import mongoose, { Schema, type Types } from 'mongoose';
import { ALL_STAFF_ROLES, type StaffRole } from '../../shared/roles.js';

export const AuditActorType = { STAFF: 'STAFF', SYSTEM: 'SYSTEM' } as const;
export type AuditActorType = (typeof AuditActorType)[keyof typeof AuditActorType];

/** One recorded change (rule 13). Entries are only ever inserted: never edited or deleted. */
export interface AuditEntryRecord {
  _id: Types.ObjectId;
  /** e.g. "settings.update", "staff.disable". */
  action: string;
  actorType: AuditActorType;
  actorId: Types.ObjectId | null;
  /** The actor's role at the time of the change. */
  actorRole: StaffRole | null;
  entityType: string;
  entityId: string;
  /** Only the fields that changed (dot paths), with their old values. Null for a create. */
  before: Record<string, unknown> | null;
  /** The same fields with their new values. For a create, the whole new record. */
  after: Record<string, unknown> | null;
  requestId: string | null;
  createdAt: Date;
}

export class AuditImmutableError extends Error {
  override name = 'AuditImmutableError';
  constructor() {
    super('Audit entries cannot be changed or deleted');
  }
}

const auditSchema = new Schema<AuditEntryRecord>(
  {
    action: { type: String, required: true },
    actorType: { type: String, enum: Object.values(AuditActorType), required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'Staff', default: null },
    actorRole: { type: String, enum: [...ALL_STAFF_ROLES, null], default: null },
    entityType: { type: String, required: true },
    entityId: { type: String, required: true },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
    requestId: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false, minimize: false },
);

// Lists are newest first (_id order) with these filters.
auditSchema.index({ entityType: 1, entityId: 1, _id: -1 });
auditSchema.index({ actorId: 1, _id: -1 });
auditSchema.index({ action: 1, _id: -1 });
auditSchema.index({ createdAt: -1 });

// No edits or deletes through the application, whatever the code path. (Database-user permissions
// that allow only insert and find are part of the deployment guide.)
const blocked = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
] as const;
for (const op of blocked) {
  auditSchema.pre(op, () => {
    throw new AuditImmutableError();
  });
}
auditSchema.pre('bulkWrite', () => {
  throw new AuditImmutableError();
});
auditSchema.pre('save', function () {
  if (!this.isNew) throw new AuditImmutableError();
});

export const AuditEntryModel = mongoose.model<AuditEntryRecord>(
  'AuditEntry',
  auditSchema,
  'audit_log',
);
