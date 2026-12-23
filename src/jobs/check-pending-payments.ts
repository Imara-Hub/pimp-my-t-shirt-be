import { checkPendingPayments } from '../modules/payments/service.js';
import type { Job } from './scheduler.js';

/** Every minute: asks the gateway about payments still waiting (in case a webhook was missed). */
export const checkPendingPaymentsJob: Job = {
  name: 'check-pending-payments',
  intervalMs: 60 * 1000,
  run: () => checkPendingPayments(),
};
