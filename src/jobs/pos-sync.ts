import { runPosSyncJob } from '../modules/pos/service.js';
import type { Job } from './scheduler.js';

/** Every 30 seconds: products, prices and stock from the POS (nothing when it is not connected). */
export const posSyncJob: Job = {
  name: 'pos-sync',
  intervalMs: 30 * 1000,
  run: () => runPosSyncJob(),
};
