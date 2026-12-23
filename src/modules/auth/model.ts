import mongoose, { Schema, type Types } from 'mongoose';

export const RevokeReason = {
  /** Exchanged for a new token by refreshSession (normal). */
  ROTATED: 'ROTATED',
  LOGOUT: 'LOGOUT',
  /** A rotated token was used again: the whole family was ended. */
  REUSE_DETECTED: 'REUSE_DETECTED',
  STAFF_DISABLED: 'STAFF_DISABLED',
  PASSWORD_CHANGED: 'PASSWORD_CHANGED',
  PASSWORD_RESET: 'PASSWORD_RESET',
} as const;
export type RevokeReason = (typeof RevokeReason)[keyof typeof RevokeReason];

/**
 * One refresh token. Each login starts a family; every refresh revokes the current token (ROTATED)
 * and creates the next one in the same family. Only the SHA-256 of the token is stored.
 */
export interface RefreshSessionDoc {
  _id: Types.ObjectId;
  staffId: Types.ObjectId;
  familyId: string;
  tokenHash: string;
  expiresAt: Date;
  /** End of the whole login (SESSION_MAX_AGE_DAYS); the document is deleted by TTL after it. */
  familyExpiresAt: Date;
  revokedAt: Date | null;
  revokedReason: RevokeReason | null;
  userAgent: string | null;
  createdAt: Date;
}

const refreshSessionSchema = new Schema<RefreshSessionDoc>(
  {
    staffId: { type: Schema.Types.ObjectId, ref: 'Staff', required: true },
    familyId: { type: String, required: true },
    tokenHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    familyExpiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, enum: [...Object.values(RevokeReason), null], default: null },
    userAgent: { type: String, default: null, maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

refreshSessionSchema.index({ tokenHash: 1 }, { unique: true });
refreshSessionSchema.index({ staffId: 1, revokedAt: 1 });
refreshSessionSchema.index({ familyId: 1 });
// Rotated tokens are kept until the family ends, so reuse can still be detected.
refreshSessionSchema.index({ familyExpiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSessionModel = mongoose.model<RefreshSessionDoc>(
  'RefreshSession',
  refreshSessionSchema,
  'refresh_sessions',
);
