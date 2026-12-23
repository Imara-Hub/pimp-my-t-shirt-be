import { maskPhone } from '../../lib/phone.js';
import type { SmsProvider } from './types.js';

export interface SentSms {
  to: string;
  text: string;
  sentAt: Date;
}

/**
 * Development and tests only (env refuses it in production): prints each SMS in the server console
 * (phone masked) and keeps the last 100 in memory for the dev-only inbox query.
 */
export class ConsoleSms implements SmsProvider {
  private readonly sent: SentSms[] = [];

  constructor(private readonly print: boolean) {}

  send(to: string, text: string): Promise<void> {
    this.sent.push({ to, text, sentAt: new Date() });
    if (this.sent.length > 100) this.sent.shift();
    if (this.print) process.stdout.write(`[dev SMS to ${maskPhone(to)}] ${text}\n`);
    return Promise.resolve();
  }

  /** Messages sent to `to`, newest first. */
  inbox(to: string): SentSms[] {
    return this.sent.filter((m) => m.to === to).reverse();
  }
}
