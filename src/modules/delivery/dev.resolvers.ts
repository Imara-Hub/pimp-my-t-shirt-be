import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as delivery from './service.js';

/** Development and test only: merged into the schema only when NODE_ENV is not production. */
export const deliveryDevResolvers: Resolvers = {
  Query: {
    devQuoteDelivery: (_parent, args) => delivery.quoteDelivery(args),
  },
};
