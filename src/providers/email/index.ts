import { getEnv } from '../../config/env.js';
import { ConsoleEmail } from './console.js';
import type { EmailProvider } from './types.js';

export type { EmailMessage, EmailProvider } from './types.js';
export { ConsoleEmail, type SentEmail } from './console.js';

let current: EmailProvider | undefined;

function fromEnv(): EmailProvider {
  const env = getEnv();
  // EMAIL_DRIVER is only `console` until the Resend adapter is added (refused in production by env.ts).
  return new ConsoleEmail(env.LOG_LEVEL !== 'silent');
}

export function getEmail(): EmailProvider {
  current ??= fromEnv();
  return current;
}

/** Tests only: use this provider instead of the one from env. */
export function setEmail(provider: EmailProvider | undefined): void {
  current = provider;
}
