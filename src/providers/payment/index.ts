import { getEnv } from '../../config/env.js';
import { MockPaymentProvider } from './mock.js';
import { NoPayments } from './none.js';
import type { PaymentProvider } from './types.js';

export type { PaymentProvider } from './types.js';
export { MockPaymentProvider } from './mock.js';
export { NoPayments } from './none.js';

let current: PaymentProvider | undefined;

function fromEnv(): PaymentProvider {
  const env = getEnv();
  // `mock` is refused in production by env.ts; the real gateway is added once its account is chosen.
  if (env.PAYMENT_DRIVER === 'none') return new NoPayments();
  return new MockPaymentProvider(env.MOCK_PAYMENT_WEBHOOK_SECRET!);
}

export function getPayments(): PaymentProvider {
  current ??= fromEnv();
  return current;
}

/** False while PAYMENT_DRIVER=none: online payment is not offered anywhere. */
export function paymentsAvailable(): boolean {
  return !(getPayments() instanceof NoPayments);
}

/** Tests only: use this provider instead of the one from env. */
export function setPayments(provider: PaymentProvider | undefined): void {
  current = provider;
}
