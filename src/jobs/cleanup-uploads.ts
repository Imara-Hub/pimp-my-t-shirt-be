import { cleanupUnattachedUploads } from '../modules/uploads/service.js';
import type { Job } from './scheduler.js';

/** Hourly: deletes uploads never attached to anything within 24 hours. */
export const cleanupUploadsJob: Job = {
  name: 'cleanup-uploads',
  intervalMs: 60 * 60 * 1000,
  run: () => cleanupUnattachedUploads(),
};
