import { sendDueNotifications } from '../modules/notifications/service.js';
import type { Job } from './scheduler.js';

/** Every 15 seconds: sends due SMS and emails from the outbox (retries with growing waits). */
export const sendNotificationsJob: Job = {
  name: 'send-notifications',
  intervalMs: 15 * 1000,
  run: () => sendDueNotifications(),
};
