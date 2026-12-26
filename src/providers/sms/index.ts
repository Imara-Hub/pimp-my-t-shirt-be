import { getEnv } from '../../config/env.js';
import { ConsoleSms } from './console.js';
import { NoSms } from './none.js';
import type { SmsProvider } from './types.js';

export type { SmsProvider } from './types.js';
export { ConsoleSms, type SentSms } from './console.js';
export { NoSms, SmsOffError } from './none.js';

let current: SmsProvider | undefined;

function fromEnv(): SmsProvider {
  const env = getEnv();
  // `console` is refused in production by env.ts; the real gateway is added once its account is chosen.
  if (env.SMS_DRIVER === 'none') return new NoSms();
  return new ConsoleSms(env.LOG_LEVEL !== 'silent');
}

export function getSms(): SmsProvider {
  current ??= fromEnv();
  return current;
}

/** False while SMS_DRIVER=none: nothing that needs an SMS (the phone code) can be offered. */
export function smsAvailable(): boolean {
  return !(getSms() instanceof NoSms);
}

/** Tests only: use this provider instead of the one from env. */
export function setSms(provider: SmsProvider | undefined): void {
  current = provider;
}
