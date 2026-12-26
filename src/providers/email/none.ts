import type { EmailProvider } from './types.js';

/**
 * No email provider yet (EMAIL_DRIVER=none, allowed in production). The outbox job leaves queued emails
 * waiting (see `emailAvailable`), so they go out once a provider is set; staff see them meanwhile on the
 * dashboard's notifications page. Sending directly always fails rather than pretending.
 */
export class NoEmail implements EmailProvider {
  send(): Promise<void> {
    return Promise.reject(new Error('email is off (EMAIL_DRIVER=none)'));
  }
}
