import { getEnv } from '../../config/env.js';
import { ConsoleEmail } from './console.js';
import { ResendEmail } from './resend.js';
import type { EmailProvider } from './types.js';

export type { EmailMessage, EmailProvider } from './types.js';
export { ConsoleEmail, type SentEmail } from './console.js';
export { ResendEmail, ResendSendError, type ResendClient } from './resend.js';

let current: EmailProvider | undefined;

function fromEnv(): EmailProvider {
  const env = getEnv();
  if (env.EMAIL_DRIVER === 'resend') {
    // env.ts requires both with EMAIL_DRIVER=resend.
    return new ResendEmail({
      apiKey: env.RESEND_API_KEY!,
      from: env.EMAIL_FROM!,
      ...(env.EMAIL_REPLY_TO ? { replyTo: env.EMAIL_REPLY_TO } : {}),
    });
  }
  // `console` is refused in production by env.ts.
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
