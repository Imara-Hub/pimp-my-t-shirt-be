import type { TransitionTable } from '../lib/state-machine.js';

/** One payment attempt for an order. */
export const PaymentAttemptStatus = {
  /** The prompt went to the buyer's phone; waiting for the gateway. */
  PENDING: 'PENDING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  /** The gateway reported a different reference, amount or currency: staff must look at it. */
  MISMATCH: 'MISMATCH',
} as const;
export type PaymentAttemptStatus = (typeof PaymentAttemptStatus)[keyof typeof PaymentAttemptStatus];

export const PAYMENT_ATTEMPT_TRANSITIONS: TransitionTable<PaymentAttemptStatus> = {
  PENDING: ['SUCCEEDED', 'FAILED', 'MISMATCH'],
  SUCCEEDED: [],
  // The gateway is the truth: a payment we gave up on (no answer, or replaced by a retry) can still
  // be paid late, or be reported with the wrong amount.
  FAILED: ['SUCCEEDED', 'MISMATCH'],
  MISMATCH: [],
};

/** The job asks the gateway about payments still PENDING after this long without a webhook. */
export const PAYMENT_CHECK_AFTER_SECONDS = 60;
/** ...and stops asking after this long (a late webhook is still handled). */
export const PAYMENT_CHECK_FOR_HOURS = 24;

/** A prompt unanswered this long may be replaced by a new one when the buyer retries. */
export const PAYMENT_PROMPT_TIMEOUT_SECONDS = 120;

/** Per-IP limit for payment retries, per 10 minutes. */
export const PAYMENT_RETRIES_PER_IP = 60;
export const PAYMENT_LIMIT_WINDOW_SECONDS = 10 * 60;
