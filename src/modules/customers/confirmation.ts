import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { getEnv } from '../../config/env.js';
import { AppError, notFound } from '../../graphql/errors.js';
import { logger } from '../../lib/logger.js';
import { maskPhone, zTzMobile } from '../../lib/phone.js';
import { AttemptLimiter } from '../../lib/rate-limit.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import {
  CODE_LENGTH,
  CODE_TTL_MINUTES,
  MAX_CODE_ATTEMPTS,
  MAX_CODES_PER_PHONE_PER_HOUR,
  MAX_RESENDS,
  PhoneConfirmationPurpose,
  PhoneConfirmationStatus,
  RESEND_COOLDOWN_SECONDS,
} from '../../shared/customers.js';
import { ErrorCode } from '../../shared/error-codes.js';
import { getSms } from '../../providers/sms/index.js';
import { getSettings } from '../settings/service.js';
import { PhoneConfirmationModel, type PhoneConfirmationRecord } from './model.js';

/*
 * How a pay-on-delivery order uses this (Feature 10):
 *   1. inside placeOrder's transaction: createPhoneConfirmation(...) -> { confirmation, code }
 *   2. after the transaction commits:   sendPhoneCode(confirmation, code)
 *   3. the buyer enters the code:       checkPhoneCode(id, code), NOT inside a transaction: a wrong
 *      code throws, and a rollback would undo the attempt count (unlimited guesses).
 *   4. then, in the order's transaction: requireConfirmed(id) and confirm the order and its stock.
 * The code never logs anyone in and never creates a session.
 */

/** Codes per phone per hour, across all confirmations (stops SMS flooding of one number). */
const perPhone = new AttemptLimiter(
  'sms_phone',
  MAX_CODES_PER_PHONE_PER_HOUR,
  60 * 60,
  'Too many codes sent to this phone number. Try again later.',
);

const zCode = z
  .string()
  .trim()
  .regex(new RegExp(`^\\d{${CODE_LENGTH}}$`), { message: `must be ${CODE_LENGTH} digits` });

/** A new random code: uniform, from the crypto random generator. */
const newCode = () =>
  randomInt(0, 10 ** CODE_LENGTH)
    .toString()
    .padStart(CODE_LENGTH, '0');

/** HMAC of the code, bound to its confirmation, so a stored hash is useless anywhere else. */
function hashCode(id: Types.ObjectId, code: string): string {
  return createHmac('sha256', getEnv().OTP_SECRET)
    .update(`${id.toHexString()}:${code}`)
    .digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000);
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

const StartInput = z
  .object({
    phone: zTzMobile,
    purpose: z.enum(PhoneConfirmationPurpose),
    reference: z.string().trim().min(1).max(100),
    language: z.enum(['sw', 'en']).default('sw'),
  })
  .strict();
export type StartPhoneConfirmation = z.input<typeof StartInput>;

/**
 * Creates the confirmation with its first code, inside the caller's transaction. Returns the code
 * in clear text only so the caller can send it after the transaction commits (sendPhoneCode).
 */
export async function createPhoneConfirmation(
  rawInput: StartPhoneConfirmation,
  session: ClientSession,
): Promise<{ confirmation: PhoneConfirmationRecord; code: string }> {
  const input = parseInput(StartInput, rawInput);
  const _id = new Types.ObjectId();
  const code = newCode();
  const now = new Date();
  const [created] = await PhoneConfirmationModel.create(
    [
      {
        _id,
        ...input,
        status: PhoneConfirmationStatus.PENDING,
        codeHash: hashCode(_id, code),
        attempts: 0,
        sends: 1,
        lastSentAt: now,
        expiresAt: minutesFromNow(CODE_TTL_MINUTES),
      },
    ],
    { session },
  );
  return { confirmation: created!.toObject<PhoneConfirmationRecord>(), code };
}

function smsText(language: 'sw' | 'en', shopName: string, code: string): string {
  return language === 'en'
    ? `${shopName}: your confirmation code is ${code}. It expires in ${CODE_TTL_MINUTES} minutes. Do not share it.`
    : `${shopName}: namba yako ya uthibitisho ni ${code}. Inaisha baada ya dakika ${CODE_TTL_MINUTES}. Usimpe mtu yeyote.`;
}

/**
 * Sends a code by SMS, within the per-phone hourly limit (TOO_MANY_REQUESTS). A gateway failure
 * gives SMS_SEND_FAILED; the buyer can ask for a new code.
 */
export async function sendPhoneCode(
  confirmation: Pick<PhoneConfirmationRecord, '_id' | 'phone' | 'language'>,
  code: string,
): Promise<void> {
  await perPhone.hit(confirmation.phone);
  await deliver(confirmation, code);
}

async function deliver(
  confirmation: Pick<PhoneConfirmationRecord, '_id' | 'phone' | 'language'>,
  code: string,
): Promise<void> {
  const shopName = (await getSettings()).name[confirmation.language];
  try {
    await getSms().send(confirmation.phone, smsText(confirmation.language, shopName, code));
  } catch (err) {
    // The code and the full phone number are never logged (rule 12).
    logger.warn(
      { err, confirmationId: confirmation._id.toHexString(), to: maskPhone(confirmation.phone) },
      'confirmation SMS failed',
    );
    throw new AppError(ErrorCode.SMS_SEND_FAILED, 'The SMS could not be sent. Try again.');
  }
}

/**
 * A new code (the old one stops working), sent by SMS. Allowed for PENDING and LOCKED
 * confirmations, at most MAX_RESENDS times, RESEND_COOLDOWN_SECONDS apart. One atomic update, so
 * parallel resends cannot get past the limits.
 */
export async function resendPhoneCode(rawId: unknown): Promise<PhoneConfirmationRecord> {
  const id = toObjectId(rawId, 'confirmationId');
  const existing = await PhoneConfirmationModel.findById(id, { phone: 1 }).lean<
    Pick<PhoneConfirmationRecord, 'phone'>
  >();
  if (!existing) throw notFound('Phone confirmation');
  // The hourly limit first, so a refused send never kills the code the buyer already has.
  await perPhone.hit(existing.phone);
  const code = newCode();
  const now = new Date();
  const updated = await PhoneConfirmationModel.findOneAndUpdate(
    {
      _id: id,
      status: { $in: [PhoneConfirmationStatus.PENDING, PhoneConfirmationStatus.LOCKED] },
      sends: { $lt: 1 + MAX_RESENDS },
      lastSentAt: { $lte: new Date(now.getTime() - RESEND_COOLDOWN_SECONDS * 1000) },
    },
    {
      $set: {
        status: PhoneConfirmationStatus.PENDING,
        codeHash: hashCode(id, code),
        attempts: 0,
        lastSentAt: now,
        expiresAt: minutesFromNow(CODE_TTL_MINUTES),
      },
      $inc: { sends: 1 },
    },
    { returnDocument: 'after' },
  ).lean<PhoneConfirmationRecord>();

  if (!updated) {
    await perPhone.forgive(existing.phone);
    const current = (await PhoneConfirmationModel.findById(id).lean<PhoneConfirmationRecord>())!;
    if (current.status === PhoneConfirmationStatus.CONFIRMED) {
      throw new AppError(ErrorCode.CODE_ALREADY_USED, 'This phone number is already confirmed');
    }
    if (current.sends >= 1 + MAX_RESENDS) {
      throw new AppError(ErrorCode.TOO_MANY_REQUESTS, 'No more codes can be sent for this order');
    }
    const waitMs = current.lastSentAt.getTime() + RESEND_COOLDOWN_SECONDS * 1000 - now.getTime();
    throw new AppError(ErrorCode.TOO_MANY_REQUESTS, 'Wait before asking for a new code', {
      retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
    });
  }
  try {
    await deliver(updated, code);
  } catch (err) {
    // The SMS did not go out: give back the resend and the wait, so the buyer can retry at once.
    await PhoneConfirmationModel.updateOne(
      { _id: id, codeHash: updated.codeHash },
      { $set: { lastSentAt: ago(RESEND_COOLDOWN_SECONDS) }, $inc: { sends: -1 } },
    );
    throw err;
  }
  return updated;
}

/** Why a code cannot be checked any more. */
function closedError(current: PhoneConfirmationRecord, now: Date): AppError {
  if (current.status === PhoneConfirmationStatus.CONFIRMED) {
    return new AppError(ErrorCode.CODE_ALREADY_USED, 'This code was already used');
  }
  if (current.status === PhoneConfirmationStatus.LOCKED || current.attempts >= MAX_CODE_ATTEMPTS) {
    return new AppError(
      ErrorCode.CODE_ATTEMPTS_EXCEEDED,
      'Too many wrong codes. Ask for a new one.',
    );
  }
  if (current.expiresAt <= now) {
    return new AppError(ErrorCode.CODE_EXPIRED, 'The code has expired. Ask for a new one.');
  }
  return new AppError(ErrorCode.CODE_INVALID, 'Wrong code');
}

const SETTLE_TRIES = 10;
const SETTLE_WAIT_MS = 25;

/**
 * The confirmation once in-flight checks have finished. Every attempt is used up but it is still
 * PENDING: the other checks are still deciding (one may be confirming the right code). Waits briefly
 * so a double-clicked right code answers CODE_ALREADY_USED, not CODE_ATTEMPTS_EXCEEDED. Nothing is
 * compared here, so this never gives an extra guess.
 */
async function settled(id: Types.ObjectId): Promise<PhoneConfirmationRecord> {
  for (let attempt = 0; ; attempt++) {
    const current = await PhoneConfirmationModel.findById(id).lean<PhoneConfirmationRecord>();
    if (!current) throw notFound('Phone confirmation');
    const deciding =
      current.status === PhoneConfirmationStatus.PENDING && current.attempts >= MAX_CODE_ATTEMPTS;
    if (!deciding || attempt >= SETTLE_TRIES) return current;
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
  }
}

/**
 * Checks a code. Run it on its own, not inside a transaction (see the note at the top). Every
 * attempt is counted with one atomic increment before the code is compared, so parallel guesses
 * cannot get past MAX_CODE_ATTEMPTS; the last wrong one locks the confirmation. A right code moves
 * PENDING to CONFIRMED exactly once, so it can never be used again.
 */
export async function checkPhoneCode(
  rawId: unknown,
  rawCode: unknown,
): Promise<PhoneConfirmationRecord> {
  const id = toObjectId(rawId, 'confirmationId');
  const code = parseInput(z.object({ code: zCode }), { code: rawCode }).code;
  const now = new Date();

  const counted = await PhoneConfirmationModel.findOneAndUpdate(
    {
      _id: id,
      status: PhoneConfirmationStatus.PENDING,
      expiresAt: { $gt: now },
      attempts: { $lt: MAX_CODE_ATTEMPTS },
    },
    { $inc: { attempts: 1 } },
    { returnDocument: 'after' },
  ).lean<PhoneConfirmationRecord>();
  if (!counted) throw closedError(await settled(id), now);

  const hash = hashCode(id, code);
  if (sameHash(hash, counted.codeHash)) {
    // Only while this is still the current code and nobody confirmed it first.
    const confirmed = await PhoneConfirmationModel.findOneAndUpdate(
      { _id: id, status: PhoneConfirmationStatus.PENDING, codeHash: hash },
      { $set: { status: PhoneConfirmationStatus.CONFIRMED, confirmedAt: now } },
      { returnDocument: 'after' },
    ).lean<PhoneConfirmationRecord>();
    if (confirmed) return confirmed;
    throw new AppError(ErrorCode.CODE_ALREADY_USED, 'This code was already used');
  }

  const attemptsLeft = MAX_CODE_ATTEMPTS - counted.attempts;
  if (attemptsLeft <= 0) {
    await PhoneConfirmationModel.updateOne(
      { _id: id, status: PhoneConfirmationStatus.PENDING, codeHash: counted.codeHash },
      { $set: { status: PhoneConfirmationStatus.LOCKED } },
    );
    throw new AppError(
      ErrorCode.CODE_ATTEMPTS_EXCEEDED,
      'Too many wrong codes. Ask for a new one.',
    );
  }
  throw new AppError(ErrorCode.CODE_INVALID, 'Wrong code', { attemptsLeft });
}

/** For the confirming transaction: the confirmation must be CONFIRMED (NOT_FOUND otherwise). */
export async function requireConfirmed(
  rawId: unknown,
  session: ClientSession,
): Promise<PhoneConfirmationRecord> {
  const found = await PhoneConfirmationModel.findOne(
    { _id: toObjectId(rawId, 'confirmationId'), status: PhoneConfirmationStatus.CONFIRMED },
    null,
    { session },
  ).lean<PhoneConfirmationRecord>();
  if (!found) throw notFound('Confirmed phone');
  return found;
}

export async function getPhoneConfirmation(rawId: unknown): Promise<PhoneConfirmationRecord> {
  const found = await PhoneConfirmationModel.findById(
    toObjectId(rawId, 'confirmationId'),
  ).lean<PhoneConfirmationRecord>();
  if (!found) throw notFound('Phone confirmation');
  return found;
}
