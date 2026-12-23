import { releaseExpiredHolds } from '../modules/stock/service.js';
import type { Job } from './scheduler.js';

/** Every minute: gives back stock held by reservations whose hold time ran out. */
export const releaseExpiredHoldsJob: Job = {
  name: 'release-expired-holds',
  intervalMs: 60 * 1000,
  run: () => releaseExpiredHolds(),
};
