import mongoose, { Schema, type Types } from 'mongoose';
import { UploadPurpose } from './rules.js';

export const UploadStatus = {
  /** Link issued; waiting for the file and completeUpload. */
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  READY: 'READY',
  REJECTED: 'REJECTED',
} as const;
export type UploadStatus = (typeof UploadStatus)[keyof typeof UploadStatus];

export interface UploadVariant {
  name: string;
  /** Key in the public bucket. */
  key: string;
  width: number;
  height: number;
  size: number;
}

export interface UploadRecord {
  _id: Types.ObjectId;
  purpose: UploadPurpose;
  status: UploadStatus;
  /** Sanitised original file name, for display and the design download name only. */
  fileName: string;
  declaredType: string;
  declaredSize: number;
  /** Where the client uploads, in the private bucket: staging/<id> (images) or designs/<id> (designs). */
  storageKey: string;
  /** The real type, detected from the file's bytes. */
  contentType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  /** WebP versions in the public bucket (images only). */
  variants: UploadVariant[];
  rejectReason: string | null;
  createdBy: Types.ObjectId | null;
  /** Public design uploads: sha256 of the key only that buyer holds. */
  uploadKeyHash: string | null;
  processingStartedAt: Date | null;
  /** What uses this upload. Unattached uploads are deleted after 24 hours. */
  attachedTo: { type: string; id: string } | null;
  attachedAt: Date | null;
  cleanupClaimedAt: Date | null;
  cleanupToken: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const variantSchema = new Schema<UploadVariant>(
  {
    name: { type: String, required: true },
    key: { type: String, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    size: { type: Number, required: true },
  },
  { _id: false },
);

const uploadSchema = new Schema<UploadRecord>(
  {
    purpose: { type: String, enum: Object.values(UploadPurpose), required: true },
    status: { type: String, enum: Object.values(UploadStatus), required: true },
    fileName: { type: String, required: true },
    declaredType: { type: String, required: true },
    declaredSize: { type: Number, required: true },
    storageKey: { type: String, required: true },
    contentType: { type: String, default: null },
    size: { type: Number, default: null },
    width: { type: Number, default: null },
    height: { type: Number, default: null },
    variants: { type: [variantSchema], default: [] },
    rejectReason: { type: String, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'Staff', default: null },
    uploadKeyHash: { type: String, default: null },
    processingStartedAt: { type: Date, default: null },
    attachedTo: {
      type: new Schema({ type: String, id: String }, { _id: false }),
      default: null,
    },
    attachedAt: { type: Date, default: null },
    cleanupClaimedAt: { type: Date, default: null },
    cleanupToken: { type: String, default: null },
  },
  { timestamps: true, versionKey: false },
);

// The cleanup job: unattached and old.
uploadSchema.index({ attachedAt: 1, createdAt: 1 });
uploadSchema.index({ 'attachedTo.type': 1, 'attachedTo.id': 1 });

export const UploadModel = mongoose.model<UploadRecord>('Upload', uploadSchema, 'uploads');
