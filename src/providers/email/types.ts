export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
}

/** Sends one email. Implementations throw on failure; the outbox job retries. */
export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
}
