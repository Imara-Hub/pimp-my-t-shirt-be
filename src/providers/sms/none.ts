import type { SmsProvider } from './types.js';

/** Thrown when something tries to send an SMS while SMS_DRIVER=none. */
export class SmsOffError extends Error {
  constructor() {
    super('SMS is off (SMS_DRIVER=none)');
  }
}

/**
 * No SMS gateway yet (SMS_DRIVER=none, allowed in production). Pay on delivery and at pickup are then
 * not offered, because they need the SMS code (see `smsAvailable`). Sending always fails, so an SMS
 * queued anyway (none should be) is retried by the outbox job and never reported as sent.
 */
export class NoSms implements SmsProvider {
  send(): Promise<void> {
    return Promise.reject(new SmsOffError());
  }
}
