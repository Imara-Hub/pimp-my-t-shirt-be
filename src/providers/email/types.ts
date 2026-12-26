export interface EmailMessage {
  /** The outbox message id: providers that support it use it so a retry is never delivered twice. */
  id?: string;
  to: string;
  subject: string;
  text: string;
}

/** Sends one email. Implementations throw on failure; the outbox job retries. */
export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
}
