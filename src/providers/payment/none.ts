import { MalformedWebhookError, type PaymentProvider } from './types.js';

/**
 * No payment gateway yet (PAYMENT_DRIVER=none, allowed in production). Online payment is then not
 * offered (see `paymentsAvailable`), so nothing should call this; if something does, it fails instead
 * of pretending a prompt was sent, and it never reports a transaction as paid.
 */
export class NoPayments implements PaymentProvider {
  readonly name = 'none';

  initiate(): Promise<never> {
    return Promise.reject(new Error('online payment is off (PAYMENT_DRIVER=none)'));
  }

  verify(): Promise<null> {
    return Promise.resolve(null);
  }

  parseWebhook(): never {
    throw new MalformedWebhookError('online payment is off (PAYMENT_DRIVER=none)');
  }
}
