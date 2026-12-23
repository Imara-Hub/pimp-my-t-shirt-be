import { getEnv } from '../../config/env.js';
import { MockPaymentProvider } from './mock.js';
import type { PaymentProvider } from './types.js';

export type { PaymentProvider } from './types.js';
export { MockPaymentProvider } from './mock.js';

let current: PaymentProvider | undefined;

function fromEnv(): PaymentProvider {
  const env = getEnv();
  // PAYMENT_DRIVER is only `mock` until the real gateway is added (refused in production by env.ts).
  return new MockPaymentProvider(env.MOCK_PAYMENT_WEBHOOK_SECRET!);
}

export function getPayments(): PaymentProvider {
  current ??= fromEnv();
  return current;
}

/** Tests only: use this provider instead of the one from env. */
export function setPayments(provider: PaymentProvider | undefined): void {
  current = provider;
}
