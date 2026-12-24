import { randomUUID, timingSafeEqual } from 'node:crypto';
import { newSecretToken, sha256Hex } from '../../lib/secret-token.js';
import { fileTypeFromBuffer } from 'file-type';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import type { StaffActor } from '../../graphql/require-staff.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { toWebpVariants, UnreadableImageError } from '../../lib/images.js';
import { logger } from '../../lib/logger.js';
import { AttemptLimiter, ipKey } from '../../lib/rate-limit.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { getStorage } from '../../providers/storage/index.js';
import type { PresignedUpload, SignedDownload } from '../../providers/storage/types.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { StaffRole } from '../../shared/roles.js';
import { zObjectId } from '../../shared/schemas.js';
import { UploadModel, UploadStatus, type UploadRecord, type UploadVariant } from './model.js';
import {
  DESIGN_LINK_SECONDS,
  PROCESSING_STALE_MS,
  SNIFF_BYTES,
  UNATTACHED_TTL_MS,
  UPLOAD_LINK_SECONDS,
  UPLOAD_RULES,
  UploadPurpose,
  type DesignRule,
  type ImageRule,
} from './rules.js';

const TOO_MANY = 'Too many uploads. Try again later.';
export const uploadLimits = {
  /** Public design uploads per IP. */
  designRequestsByIp: new AttemptLimiter('upload_design_ip', 10, 60 * 60, TOO_MANY),
  designCompletesByIp: new AttemptLimiter('upload_design_complete_ip', 30, 60 * 60, TOO_MANY),
  /** Staff photo uploads per staff member. */
  imageRequestsByStaff: new AttemptLimiter('upload_image_staff', 200, 60 * 60, TOO_MANY),
};

export interface ClientMeta {
  ip: string | null;
}

export interface UploadTarget extends PresignedUpload {
  uploadId: string;
  maxBytes: number;
}

const BIDI_CONTROLS = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);
function isUnsafeNameChar(c: string): boolean {
  const code = c.codePointAt(0)!;
  return code < 32 || code === 127 || BIDI_CONTROLS.has(code) || c === '/' || c === '\\';
}

const zFileName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  // Keep it printable: no control characters, direction overrides (which can disguise an
  // extension, e.g. "design\u202Efdp.exe") or path separators.
  .transform((v) => [...v].map((c) => (isUnsafeNameChar(c) ? '_' : c)).join(''));

const zSize = z.number().int().min(1);

const RequestImageUploadInput = z.object({
  purpose: z.enum([
    UploadPurpose.PRODUCT_PHOTO,
    UploadPurpose.SHOP_LOGO,
    UploadPurpose.CATEGORY_IMAGE,
    UploadPurpose.BANNER_IMAGE,
    UploadPurpose.PAGE_IMAGE,
  ]),
  contentType: z.string().trim().toLowerCase(),
  size: zSize,
  fileName: zFileName,
});

const RequestDesignUploadInput = z.object({
  contentType: z.string().trim().toLowerCase(),
  size: zSize,
  fileName: zFileName,
});

const hashKey = sha256Hex;

const uploadNotFound = () => notFound('Upload');

/** Size and declared type against the purpose's limits, as BAD_USER_INPUT with field details. */
function checkDeclared(rule: ImageRule | DesignRule, contentType: string, size: number): void {
  const fields: Record<string, string> = {};
  if (!rule.types.includes(contentType))
    fields.contentType = `must be one of ${rule.types.join(', ')}`;
  if (size > rule.maxBytes) fields.size = `must be at most ${rule.maxBytes} bytes`;
  if (Object.keys(fields).length) {
    throw new AppError(ErrorCode.BAD_USER_INPUT, 'Invalid upload', { fields });
  }
}

function assertMayUpload(actor: StaffActor, rule: ImageRule): void {
  if (actor.role !== StaffRole.OWNER && !rule.roles.includes(actor.role)) {
    throw new AppError(ErrorCode.FORBIDDEN, 'Not allowed to upload this kind of file');
  }
}

async function createUpload(
  fields: Pick<UploadRecord, 'purpose' | 'fileName' | 'declaredType' | 'declaredSize'> & {
    createdBy: Types.ObjectId | null;
    uploadKeyHash: string | null;
  },
): Promise<{ upload: UploadRecord; target: PresignedUpload }> {
  const _id = new Types.ObjectId();
  const kind = UPLOAD_RULES[fields.purpose].kind;
  // Images wait in staging (private) until checked and converted; designs stay in the private bucket.
  const storageKey = `${kind === 'image' ? 'staging' : 'designs'}/${_id.toHexString()}`;
  const [created] = await UploadModel.create([
    { _id, ...fields, status: UploadStatus.PENDING, storageKey },
  ]);
  const target = await getStorage().presignUpload({
    bucket: 'private',
    key: storageKey,
    contentType: fields.declaredType,
    contentLength: fields.declaredSize,
    expiresInSeconds: UPLOAD_LINK_SECONDS,
  });
  return { upload: created!.toObject<UploadRecord>(), target };
}

/** A staff upload's link (no upload key: staff uploads are tied to the staff member). */
async function staffUploadTarget(
  actor: StaffActor,
  purpose: UploadPurpose,
  input: { fileName: string; contentType: string; size: number },
  rule: { maxBytes: number },
): Promise<UploadTarget> {
  const { upload, target } = await createUpload({
    purpose,
    fileName: input.fileName,
    declaredType: input.contentType,
    declaredSize: input.size,
    createdBy: new Types.ObjectId(actor.staffId),
    uploadKeyHash: null,
  });
  return { ...target, uploadId: upload._id.toHexString(), maxBytes: rule.maxBytes };
}

/** Staff: an upload link for a product photo (OWNER, MANAGER) or the shop logo (OWNER). */
export async function requestImageUpload(
  actor: StaffActor,
  rawInput: unknown,
): Promise<UploadTarget> {
  const input = parseInput(RequestImageUploadInput, rawInput);
  const rule = UPLOAD_RULES[input.purpose] as ImageRule;
  assertMayUpload(actor, rule);
  checkDeclared(rule, input.contentType, input.size);
  await uploadLimits.imageRequestsByStaff.hit(actor.staffId);

  return staffUploadTarget(actor, input.purpose, input, rule);
}

/**
 * Public: an upload link for a customer design. The returned uploadKey is the buyer's proof of
 * ownership: only its holder can complete the upload or, later, attach it to an order.
 */
export async function requestDesignUpload(
  rawInput: unknown,
  meta: ClientMeta,
): Promise<UploadTarget & { uploadKey: string }> {
  const input = parseInput(RequestDesignUploadInput, rawInput);
  const rule = UPLOAD_RULES.CUSTOMER_DESIGN;
  checkDeclared(rule, input.contentType, input.size);
  await uploadLimits.designRequestsByIp.hit(ipKey(meta.ip));

  const uploadKey = newSecretToken(24);
  const { upload, target } = await createUpload({
    purpose: UploadPurpose.CUSTOMER_DESIGN,
    fileName: input.fileName,
    declaredType: input.contentType,
    declaredSize: input.size,
    createdBy: null,
    uploadKeyHash: hashKey(uploadKey),
  });
  return { ...target, uploadId: upload._id.toHexString(), maxBytes: rule.maxBytes, uploadKey };
}

/**
 * Takes the upload for processing, so two parallel calls never process it twice. An upload the
 * cleanup job has claimed is never processed.
 */
async function claimForProcessing(id: Types.ObjectId): Promise<UploadRecord | null> {
  const now = new Date();
  return UploadModel.findOneAndUpdate(
    {
      _id: id,
      cleanupClaimedAt: null,
      $or: [
        { status: UploadStatus.PENDING },
        {
          status: UploadStatus.PROCESSING,
          processingStartedAt: { $lt: new Date(now.getTime() - PROCESSING_STALE_MS) },
        },
      ],
    },
    { $set: { status: UploadStatus.PROCESSING, processingStartedAt: now } },
    { returnDocument: 'after' },
  ).lean<UploadRecord>();
}

class Rejection extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

async function reject(upload: UploadRecord, rejection: Rejection): Promise<never> {
  await getStorage().delete('private', upload.storageKey);
  await UploadModel.updateOne(
    { _id: upload._id },
    {
      $set: {
        status: UploadStatus.REJECTED,
        rejectReason: rejection.code,
        processingStartedAt: null,
      },
    },
  );
  logger.info({ uploadId: upload._id.toString(), reason: rejection.code }, 'upload rejected');
  throw new AppError(rejection.code, rejection.message);
}

/** The outcome of an upload that is no longer PENDING: the record, or the error it was rejected with. */
async function settledResult(id: Types.ObjectId): Promise<UploadRecord> {
  const current = await UploadModel.findById(id).lean<UploadRecord>();
  if (!current || current.cleanupClaimedAt) throw uploadNotFound();
  if (current.status === UploadStatus.READY) return current;
  if (current.status === UploadStatus.REJECTED) {
    throw new AppError(
      (current.rejectReason as ErrorCode | null) ?? ErrorCode.INVALID_FILE_TYPE,
      'This upload was rejected',
    );
  }
  throw new AppError(
    ErrorCode.UPLOAD_PROCESSING,
    'This upload is being processed. Try again shortly.',
  );
}

/** The file's real type when it is one of `types`; otherwise the upload is rejected (throws). */
async function allowedType(
  upload: UploadRecord,
  types: readonly string[],
  bytes: Buffer | null,
): Promise<string> {
  const type = bytes ? await detectType(bytes) : null;
  if (!type || !types.includes(type)) {
    return reject(
      upload,
      new Rejection(ErrorCode.INVALID_FILE_TYPE, `Allowed: ${types.join(', ')}`),
    );
  }
  return type;
}

async function detectType(buffer: Buffer): Promise<string | null> {
  return (await fileTypeFromBuffer(buffer))?.mime ?? null;
}

/**
 * Checks the stored file and finishes the upload:
 * - the file must be there and exactly the declared size;
 * - its real type (from its bytes, not the name or declared type) must be allowed;
 * - images become WebP variants in the public bucket and the staged original is deleted;
 * - designs are kept unchanged in the private bucket.
 * Calling it again after it finished returns the same result.
 */
async function processUpload(id: Types.ObjectId): Promise<UploadRecord> {
  const upload = await claimForProcessing(id);
  if (!upload) return settledResult(id);
  const storage = getStorage();
  const rule = UPLOAD_RULES[upload.purpose];

  try {
    const head = await storage.head('private', upload.storageKey);
    if (!head) {
      await UploadModel.updateOne(
        { _id: id },
        { $set: { status: UploadStatus.PENDING, processingStartedAt: null } },
      );
      throw new AppError(ErrorCode.UPLOAD_NOT_RECEIVED, 'The file has not been uploaded yet');
    }
    if (head.size !== upload.declaredSize) {
      return await reject(
        upload,
        new Rejection(ErrorCode.FILE_SIZE_MISMATCH, 'The file is not the declared size'),
      );
    }

    if (rule.kind === 'design') {
      const start = await storage.read('private', upload.storageKey, SNIFF_BYTES);
      const type = await allowedType(upload, rule.types, start);
      return await markReady(upload, { contentType: type, size: head.size, variants: [] });
    }

    const body = await storage.read('private', upload.storageKey);
    if (!body)
      throw new AppError(ErrorCode.UPLOAD_NOT_RECEIVED, 'The file has not been uploaded yet');
    const type = await allowedType(upload, rule.types, body);
    let processed: Awaited<ReturnType<typeof toWebpVariants>>;
    try {
      processed = await toWebpVariants(body, rule.variants);
    } catch (err) {
      if (err instanceof UnreadableImageError) {
        return await reject(
          upload,
          new Rejection(ErrorCode.INVALID_FILE_TYPE, 'The image could not be read'),
        );
      }
      throw err;
    }
    const variants: UploadVariant[] = [];
    for (const v of processed.variants) {
      const key = `${rule.folder}/${upload._id.toHexString()}/${v.name}.webp`;
      // Each upload has its own key, so the files never change and can be cached forever.
      await storage.put({
        bucket: 'public',
        key,
        body: v.body,
        contentType: 'image/webp',
        cacheControl: 'public, max-age=31536000, immutable',
      });
      variants.push({ name: v.name, key, width: v.width, height: v.height, size: v.body.length });
    }
    const ready = await markReady(upload, {
      contentType: type,
      size: head.size,
      variants,
      width: processed.width,
      height: processed.height,
    });
    // Best effort: the upload is already READY, so a failed delete must not fail the request.
    await storage
      .delete('private', upload.storageKey)
      .catch((err: unknown) =>
        logger.warn(
          { err, uploadId: upload._id.toString() },
          'could not delete the staged original',
        ),
      );
    return ready;
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Unexpected (e.g. storage unavailable): give the upload back so the client can retry.
    await UploadModel.updateOne(
      { _id: id, status: UploadStatus.PROCESSING },
      { $set: { status: UploadStatus.PENDING, processingStartedAt: null } },
    );
    throw err;
  }
}

async function markReady(
  upload: UploadRecord,
  result: Pick<UploadRecord, 'contentType' | 'size' | 'variants'> & {
    width?: number;
    height?: number;
  },
): Promise<UploadRecord> {
  const ready = await UploadModel.findOneAndUpdate(
    { _id: upload._id, status: UploadStatus.PROCESSING },
    {
      $set: {
        status: UploadStatus.READY,
        contentType: result.contentType,
        size: result.size,
        variants: result.variants,
        width: result.width ?? null,
        height: result.height ?? null,
        processingStartedAt: null,
      },
    },
    { returnDocument: 'after' },
  ).lean<UploadRecord>();
  if (!ready) throw uploadNotFound();
  logger.info({ uploadId: upload._id.toString(), purpose: upload.purpose }, 'upload ready');
  return ready;
}

/** Staff: finishes a photo or logo upload. */
export async function completeImageUpload(
  actor: StaffActor,
  uploadId: unknown,
): Promise<UploadRecord> {
  const id = toObjectId(uploadId, 'uploadId');
  const upload = await UploadModel.findById(id).lean<UploadRecord>();
  if (!upload) throw uploadNotFound();
  const rule = UPLOAD_RULES[upload.purpose];
  if (rule.kind !== 'image') throw uploadNotFound();
  assertMayUpload(actor, rule);
  return processUpload(id);
}

function keyMatches(upload: UploadRecord, uploadKey: string): boolean {
  if (!upload.uploadKeyHash) return false;
  const a = Buffer.from(upload.uploadKeyHash, 'hex');
  const b = Buffer.from(hashKey(uploadKey), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Public: finishes a design upload. Unknown id and wrong key look the same (NOT_FOUND). */
export async function completeDesignUpload(
  rawArgs: unknown,
  meta: ClientMeta,
): Promise<UploadRecord> {
  const args = parseInput(
    z.object({ uploadId: zObjectId, uploadKey: z.string().min(1).max(100) }),
    rawArgs,
  );
  await uploadLimits.designCompletesByIp.hit(ipKey(meta.ip));
  const id = new Types.ObjectId(args.uploadId);
  const upload = await UploadModel.findById(id).lean<UploadRecord>();
  if (
    !upload ||
    upload.purpose !== UploadPurpose.CUSTOMER_DESIGN ||
    !keyMatches(upload, args.uploadKey)
  ) {
    throw uploadNotFound();
  }
  return processUpload(id);
}

/** Staff: a 5-minute link to open a customer design or a custom-order preview. */
export async function designDownloadUrl(uploadId: unknown): Promise<SignedDownload> {
  return privateDownloadUrl(uploadId, [
    UploadPurpose.CUSTOMER_DESIGN,
    UploadPurpose.CUSTOM_PREVIEW,
  ]);
}

/**
 * A short-lived signed link to a READY private file of one of `purposes`; NOT_FOUND otherwise. The
 * only way to read a private file (callers decide who may: staff, or the buyer for their preview).
 */
export async function privateDownloadUrl(
  uploadId: unknown,
  purposes: readonly UploadPurpose[],
  expiresInSeconds = DESIGN_LINK_SECONDS,
): Promise<SignedDownload> {
  const id = toObjectId(uploadId, 'uploadId');
  const upload = await UploadModel.findById(id).lean<UploadRecord>();
  if (!upload || !purposes.includes(upload.purpose) || upload.status !== UploadStatus.READY) {
    throw uploadNotFound();
  }
  return getStorage().presignDownload({
    key: upload.storageKey,
    expiresInSeconds,
    downloadName: upload.fileName,
  });
}

/** Staff (OWNER, MANAGER): an upload link for a custom-order preview (private bucket). */
export async function requestPreviewUpload(
  actor: StaffActor,
  rawInput: unknown,
): Promise<UploadTarget> {
  const input = parseInput(RequestDesignUploadInput, rawInput);
  const rule = UPLOAD_RULES.CUSTOM_PREVIEW;
  checkDeclared(rule, input.contentType, input.size);
  await uploadLimits.imageRequestsByStaff.hit(actor.staffId);
  return staffUploadTarget(actor, UploadPurpose.CUSTOM_PREVIEW, input, rule);
}

/** Staff: checks the preview's real type (PNG, JPEG, WebP or PDF). */
export async function completePreviewUpload(rawId: unknown): Promise<UploadRecord> {
  const id = toObjectId(rawId, 'uploadId');
  const upload = await UploadModel.findById(id).lean<UploadRecord>();
  if (!upload || upload.purpose !== UploadPurpose.CUSTOM_PREVIEW) throw uploadNotFound();
  return processUpload(id);
}

/** The buyer's proof that a design upload is theirs (checked when attaching it to a custom order). */
export async function checkUploadKey(rawId: unknown, uploadKey: unknown): Promise<void> {
  const id = toObjectId(rawId, 'designUploadId');
  const upload = await UploadModel.findById(id).lean<UploadRecord>();
  if (
    !upload ||
    upload.purpose !== UploadPurpose.CUSTOMER_DESIGN ||
    typeof uploadKey !== 'string' ||
    !keyMatches(upload, uploadKey)
  ) {
    throw uploadNotFound();
  }
}

export interface AttachTarget {
  type: string;
  id: string;
}

/**
 * Marks a READY upload as used by `owner`, inside the caller's transaction. Fails with
 * UPLOAD_NOT_USABLE if it is not ready, of another purpose, already used, or being cleaned up.
 * Re-attaching to the same owner is allowed (a repeated save).
 */
export async function attachUpload(
  input: { uploadId: unknown; purpose: UploadPurpose; owner: AttachTarget },
  session: ClientSession,
): Promise<UploadRecord> {
  const id = toObjectId(input.uploadId, 'uploadId');
  const attached = await UploadModel.findOneAndUpdate(
    {
      _id: id,
      purpose: input.purpose,
      status: UploadStatus.READY,
      cleanupClaimedAt: null,
      $or: [{ attachedAt: null }, { attachedTo: input.owner }],
    },
    { $set: { attachedTo: input.owner, attachedAt: new Date() } },
    { returnDocument: 'after', session },
  ).lean<UploadRecord>();
  if (!attached) {
    throw new AppError(ErrorCode.UPLOAD_NOT_USABLE, 'This upload cannot be used here');
  }
  return attached;
}

/** Frees an upload that is no longer used; the cleanup job deletes it once it is old enough. */
export async function detachUpload(
  uploadId: Types.ObjectId,
  session: ClientSession,
): Promise<void> {
  await UploadModel.updateOne(
    { _id: uploadId },
    { $set: { attachedTo: null, attachedAt: null } },
    { session },
  );
}

/** An image in use, as stored on what uses it: the upload and the public keys of its versions. */
export interface AttachedImage {
  uploadId: Types.ObjectId;
  key: string;
  thumbnailKey: string;
}

/**
 * Sets an image field (a logo, a category image, a banner...): attaches the new READY upload, or
 * none when `uploadId` is null, and frees the one it replaces. Inside the caller's transaction.
 * Giving the same upload again keeps it.
 */
export async function replaceImage(
  input: {
    uploadId: string | null;
    purpose: UploadPurpose;
    owner: AttachTarget;
    previous: Types.ObjectId | null;
  },
  session: ClientSession,
): Promise<AttachedImage | null> {
  let next: AttachedImage | null = null;
  if (input.uploadId !== null) {
    const upload = await attachUpload(
      { uploadId: input.uploadId, purpose: input.purpose, owner: input.owner },
      session,
    );
    next = {
      uploadId: upload._id,
      key: variantKey(upload, 'large')!,
      thumbnailKey: variantKey(upload, 'thumb')!,
    };
  }
  if (input.previous && input.previous.toHexString() !== input.uploadId) {
    await detachUpload(input.previous, session);
  }
  return next;
}

/** The stored columns of an image field named `prefix` (logo → logoUploadId, logoKey, ...). */
export function imageColumns<P extends string>(
  prefix: P,
  image: AttachedImage | null,
): Record<`${P}UploadId`, Types.ObjectId | null> &
  Record<`${P}Key` | `${P}ThumbnailKey`, string | null> {
  return {
    [`${prefix}UploadId`]: image?.uploadId ?? null,
    [`${prefix}Key`]: image?.key ?? null,
    [`${prefix}ThumbnailKey`]: image?.thumbnailKey ?? null,
  } as Record<`${P}UploadId`, Types.ObjectId | null> &
    Record<`${P}Key` | `${P}ThumbnailKey`, string | null>;
}

/** Public bucket key of an image upload's `large` or `thumb` version. */
export function variantKey(upload: UploadRecord, name: 'large' | 'thumb'): string | null {
  return upload.variants.find((v) => v.name === name)?.key ?? null;
}

/** Public URL for a public bucket key (null stays null). */
export function publicUrlOf(key: string | null): string | null {
  return key ? getStorage().publicUrl(key) : null;
}

/** Public URLs of an image upload's versions. */
export function imageUrls(upload: UploadRecord): {
  url: string | null;
  thumbnailUrl: string | null;
} {
  return {
    url: publicUrlOf(variantKey(upload, 'large')),
    thumbnailUrl: publicUrlOf(variantKey(upload, 'thumb')),
  };
}

/**
 * Deletes uploads (files and records) that are still unattached 24 hours after creation.
 * Safe to run on several servers at once: each upload is claimed with one atomic update and only
 * its claimer deletes it; attaching refuses a claimed upload.
 */
export async function cleanupUnattachedUploads(
  options: { now?: Date; batchLimit?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - UNATTACHED_TTL_MS);
  const staleClaim = new Date(now.getTime() - 10 * 60 * 1000);
  const activeProcessing = new Date(now.getTime() - PROCESSING_STALE_MS);
  const storage = getStorage();
  let deleted = 0;

  for (let i = 0; i < (options.batchLimit ?? 500); i++) {
    const token = randomUUID();
    const upload = await UploadModel.findOneAndUpdate(
      {
        attachedAt: null,
        createdAt: { $lt: cutoff },
        $or: [{ cleanupClaimedAt: null }, { cleanupClaimedAt: { $lt: staleClaim } }],
        // Never while it is being processed: its WebP files could be written after the delete.
        $nor: [
          { status: UploadStatus.PROCESSING, processingStartedAt: { $gte: activeProcessing } },
        ],
      },
      { $set: { cleanupClaimedAt: now, cleanupToken: token } },
      { returnDocument: 'after' },
    ).lean<UploadRecord>();
    if (!upload) break;

    await storage.delete('private', upload.storageKey);
    for (const v of upload.variants) await storage.delete('public', v.key);
    const res = await UploadModel.deleteOne({
      _id: upload._id,
      cleanupToken: token,
      attachedAt: null,
    });
    deleted += res.deletedCount;
  }
  if (deleted) logger.info({ deleted }, 'unattached uploads deleted');
  return deleted;
}
