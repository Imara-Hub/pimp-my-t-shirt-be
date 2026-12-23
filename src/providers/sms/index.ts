import { getEnv } from '../../config/env.js';
import { ConsoleSms } from './console.js';
import type { SmsProvider } from './types.js';

export type { SmsProvider } from './types.js';
export { ConsoleSms, type SentSms } from './console.js';

let current: SmsProvider | undefined;

function fromEnv(): SmsProvider {
  const env = getEnv();
  // SMS_DRIVER is only `console` until a real gateway is added (refused in production by env.ts).
  return new ConsoleSms(env.LOG_LEVEL !== 'silent');
}

export function getSms(): SmsProvider {
  current ??= fromEnv();
  return current;
}

/** Tests only: use this provider instead of the one from env. */
export function setSms(provider: SmsProvider | undefined): void {
  current = provider;
}
