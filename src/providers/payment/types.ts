/** What the gateway says about a transaction. */
export type GatewayStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export interface InitiateRequest {
  /** Our payment id: the gateway must return it, so a transaction can be matched to our payment. */
  reference: string;
  /** Whole TZS. */
  amount: number;
  currency: 'TZS';
  /** E.164 mobile-money number the prompt goes to. */
  phone: string;
  description: string;
}

export interface InitiateResult {
  /** The gateway's id for the transaction. */
  providerReference: string;
}

/** The gateway's own record of a transaction, fetched from the gateway (never from a webhook body). */
export interface GatewayTransaction {
  providerReference: string;
  reference: string;
  amount: number;
  currency: string;
  status: GatewayStatus;
}

/** A webhook that passed its signature check: only which transaction to ask the gateway about. */
export interface WebhookNotice {
  /** Unique per event, so duplicates can be ignored. */
  eventId: string;
  providerReference: string;
}

/** Thrown by parseWebhook when the signature does not match. */
export class InvalidWebhookSignatureError extends Error {
  constructor() {
    super('invalid webhook signature');
  }
}

/** Thrown by parseWebhook when the body is not a webhook this gateway sends. */
export class MalformedWebhookError extends Error {}

export interface PaymentProvider {
  /** Used in the webhook URL: /webhooks/payments/<name>. */
  readonly name: string;
  /** Sends the payment prompt to the buyer's phone. */
  initiate(request: InitiateRequest): Promise<InitiateResult>;
  /** Asks the gateway for the transaction; null if it does not know it. */
  verify(providerReference: string): Promise<GatewayTransaction | null>;
  /** Checks the signature against the exact raw bytes, then reads the event. */
  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): WebhookNotice;
  /** Optional: not every gateway can refund through its API (Feature 12 records manual refunds). */
  refund?(providerReference: string, amount: number): Promise<{ refundReference: string }>;
}
