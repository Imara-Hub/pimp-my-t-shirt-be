import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { maskPhone } from '../../lib/phone.js';
import * as notifications from './service.js';

export const notificationsResolvers: Resolvers = {
  Query: {
    notificationOutbox: (_p, args) => notifications.listOutbox(args),
  },
  Mutation: {
    retryNotification: (_p, { id }) => notifications.retryNotification(id),
  },
  Order: {
    notifications: (o, _a, ctx) => ctx.loaders.notificationsByOrderId.load(o._id.toHexString()),
  },
  Notification: {
    id: (n) => n._id.toHexString(),
    to: (n) => (n.channel === 'SMS' ? maskPhone(n.to) : n.to),
  },
};
