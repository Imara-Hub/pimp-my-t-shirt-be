import { sendPosCalls } from '../modules/pos/call-runner.js';
import type { Job } from './scheduler.js';

/** Every 5 seconds: the steps of online orders' POS holds (confirm, sell, release, return). */
export const posCallsJob: Job = {
  name: 'pos-calls',
  intervalMs: 5 * 1000,
  run: () => sendPosCalls(),
};
