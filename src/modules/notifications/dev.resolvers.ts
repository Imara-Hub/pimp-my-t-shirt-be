import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { ConsoleEmail, getEmail } from '../../providers/email/index.js';
import { sendDueNotifications } from './service.js';

/** Development and test only: merged into the schema only when NODE_ENV is not production. */
export const notificationsDevResolvers: Resolvers = {
  Query: {
    devEmailInbox: (_p, { to }) => {
      const email = getEmail();
      return email instanceof ConsoleEmail ? email.inbox(to) : [];
    },
  },
  Mutation: {
    devSendNotifications: async () => (await sendDueNotifications()).sent,
  },
};
