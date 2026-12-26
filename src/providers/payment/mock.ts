import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import mongoose, { Schema } from 'mongoose';
import {
  InvalidWebhookSignatureError,
  MalformedWebhookError,
  type GatewayStatus,
  type GatewayTransaction,
  type InitiateRequest,
  type InitiateResult,
  type PaymentProvider,
  type WebhookNotice,
} from './types.js';

/** Header carrying the mock gateway's HMAC-SHA256 (hex) of the raw body. */
export const MOCK_SIGNATURE_HEADER = 'x-mock-signature';

interface MockTransaction extends GatewayTransaction {
  _id: string;
  phone: string;
  createdAt: Date;
}

/**
 * The mock gateway's own records, in the database so every server process (and `verify`) sees the
 * same thing, like a real gateway. Development and tests only.
 */
const MockTransactionModel = mongoose.model<MockTransaction>(
  'MockPaymentTransaction',
  new Schema<MockTransaction>(
    {
      _id: String,
      reference: { type: String, required: true },
      amount: { type: Number, required: true },
      currency: { type: String, required: true },
      phone: { type: String, required: true },
      status: { type: String, required: true },
      providerReference: { type: String, required: true },
      createdAt: { type: Date, required: true },
    },
    { versionKey: false },
  ),
  'mock_payment_transactions',
);

export interface SimulatedWebhook {
  body: string;
  signature: string;
}

/** A stand-in gateway: never in production (env.ts refuses it). */
export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock';

  constructor(private readonly secret: string) {}

  async initiate(request: InitiateRequest): Promise<InitiateResult> {
    const providerReference = `MOCK-${randomUUID()}`;
    await MockTransactionModel.create({
      _id: providerReference,
      providerReference,
      reference: request.reference,
      amount: request.amount,
      currency: request.currency,
      phone: request.phone,
      status: 'PENDING',
      createdAt: new Date(),
    });
    return { providerReference };
  }

  async verify(providerReference: string): Promise<GatewayTransaction | null> {
    const t = await MockTransactionModel.findById(providerReference).lean<MockTransaction>();
    return t
      ? {
          providerReference: t.providerReference,
          reference: t.reference,
          amount: t.amount,
          currency: t.currency,
          status: t.status,
        }
      : null;
  }

  sign(rawBody: string | Buffer): string {
    return createHmac('sha256', this.secret).update(rawBody).digest('hex');
  }

  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): WebhookNotice {
    const given = headers[MOCK_SIGNATURE_HEADER];
    const expected = Buffer.from(this.sign(rawBody), 'hex');
    const actual = Buffer.from(typeof given === 'string' ? given : '', 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new InvalidWebhookSignatureError();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new MalformedWebhookError('not JSON');
    }
    const { eventId, providerReference } = (parsed ?? {}) as Record<string, unknown>;
    if (typeof eventId !== 'string' || typeof providerReference !== 'string') {
      throw new MalformedWebhookError('eventId and providerReference are required');
    }
    return { eventId, providerReference };
  }

  /**
   * Development only: what the gateway would do when the buyer pays (or not). Changes the gateway's
   * own record (a different amount or currency simulates a gateway reporting something we did not
   * ask for), then returns the signed webhook it would send.
   */
  async simulate(
    providerReference: string,
    outcome: Exclude<GatewayStatus, 'PENDING'>,
    overrides: { amount?: number; currency?: string; reference?: string; eventId?: string } = {},
  ): Promise<SimulatedWebhook> {
    const set: Record<string, unknown> = { status: outcome };
    if (overrides.amount !== undefined) set.amount = overrides.amount;
    if (overrides.currency !== undefined) set.currency = overrides.currency;
    if (overrides.reference !== undefined) set.reference = overrides.reference;
    const found = await MockTransactionModel.updateOne({ _id: providerReference }, { $set: set });
    if (found.matchedCount === 0) throw new Error('unknown mock transaction');
    // The body says only which transaction changed: the server asks the gateway for the rest.
    const body = JSON.stringify({
      eventId: overrides.eventId ?? `evt_${randomUUID()}`,
      providerReference,
      status: outcome,
    });
    return { body, signature: this.sign(body) };
  }
}
