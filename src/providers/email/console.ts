import type { EmailMessage, EmailProvider } from './types.js';

export interface SentEmail extends EmailMessage {
  sentAt: Date;
}

/**
 * Development and tests only (env refuses it in production): prints the subject of each email in the
 * server console (never the address or body) and keeps the last 100 for the dev-only inbox query.
 */
export class ConsoleEmail implements EmailProvider {
  private readonly sent: SentEmail[] = [];

  constructor(private readonly print: boolean) {}

  send(message: EmailMessage): Promise<void> {
    this.sent.push({ ...message, sentAt: new Date() });
    if (this.sent.length > 100) this.sent.shift();
    if (this.print) process.stdout.write(`[dev email] ${message.subject}\n`);
    return Promise.resolve();
  }

  /** Emails sent to `to`, newest first. */
  inbox(to: string): SentEmail[] {
    return this.sent.filter((m) => m.to === to.toLowerCase() || m.to === to).reverse();
  }
}
