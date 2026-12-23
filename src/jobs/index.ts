import { cleanupUploadsJob } from './cleanup-uploads.js';
import type { Job } from './scheduler.js';

export const allJobs: readonly Job[] = [cleanupUploadsJob];
