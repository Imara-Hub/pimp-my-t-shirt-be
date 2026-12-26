import { checkPendingPaymentsJob } from './check-pending-payments.js';
import { cleanupUploadsJob } from './cleanup-uploads.js';
import { releaseExpiredHoldsJob } from './release-expired-holds.js';
import { liveScheduleJob } from './live-schedule.js';
import { posCallsJob } from './pos-calls.js';
import { posSyncJob } from './pos-sync.js';
import { sendNotificationsJob } from './send-notifications.js';
import type { Job } from './scheduler.js';

export const allJobs: readonly Job[] = [
  cleanupUploadsJob,
  releaseExpiredHoldsJob,
  checkPendingPaymentsJob,
  sendNotificationsJob,
  liveScheduleJob,
  posSyncJob,
  posCallsJob,
];
