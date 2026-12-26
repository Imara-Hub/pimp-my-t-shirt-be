import { Resend } from 'resend';
import type { EmailMessage, EmailProvider } from './types.js';

/** How long one send may take before it counts as failed (the outbox job retries it later). */
export const RESEND_TIMEOUT_MS = 15_000;

/** The part of Resend's SDK this adapter uses: injectable, so tests never reach the network. */
export interface ResendClient {
  emails: {
    send(
      payload: { from: string; to: string; subject: string; text: string; replyTo?: string },
      options: { idempotencyKey?: string; signal?: AbortSignal },
    ): Promise<{
      data: { id: string } | null;
      error: { name: string; message: string; statusCode: number | null } | null;
    }>;
  };
}

/**
 * Thrown when Resend refuses or cannot be reached. Carries only Resend's error name and HTTP status:
 * never the address, the subject or the text, so it is safe to log.
 */
export class ResendSendError extends Error {
  constructor(
    readonly errorName: string,
    readonly statusCode: number | null,
  ) {
    super(`Resend did not send the email: ${errorName} (${statusCode ?? 'no response'})`);
  }
}

/**
 * Sends through Resend's official SDK (`resend`), which owns the API address and request format.
 * Plain-text emails. Each message's outbox id is sent as the idempotency key, so a retry after a timeout
 * whose first attempt did reach Resend is not sent twice. Any failure throws: the outbox job retries
 * with its backoff and gives up after its last attempt.
 */
export class ResendEmail implements EmailProvider {
  private readonly client: ResendClient;

  constructor(
    private readonly config: { apiKey: string; from: string; replyTo?: string },
    client?: ResendClient,
  ) {
    this.client = client ?? new Resend(config.apiKey);
  }

  async send(message: EmailMessage): Promise<void> {
    let result: Awaited<ReturnType<ResendClient['emails']['send']>>;
    try {
      result = await this.client.emails.send(
        {
          from: this.config.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(this.config.replyTo ? { replyTo: this.config.replyTo } : {}),
        },
        {
          ...(message.id ? { idempotencyKey: `outbox-${message.id}` } : {}),
          signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
        },
      );
    } catch {
      // The SDK normally answers with { error }, but a thrown network failure is treated the same.
      throw new ResendSendError('network_error', null);
    }
    if (result.error) throw new ResendSendError(result.error.name, result.error.statusCode);
    if (!result.data?.id) throw new ResendSendError('no_email_id', null);
  }
}
