import { runLiveSchedule } from '../modules/live/service.js';
import type { Job } from './scheduler.js';

/** Every 30 seconds: starts scheduled live sessions and ends those past their end time. */
export const liveScheduleJob: Job = {
  name: 'live-schedule',
  intervalMs: 30 * 1000,
  run: () => runLiveSchedule(),
};
