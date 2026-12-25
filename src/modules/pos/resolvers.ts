import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { posSyncStatus, syncFromPosNow } from './service.js';

export const posResolvers: Resolvers = {
  Query: {
    posSyncStatus: () => posSyncStatus(),
  },
  Mutation: {
    syncFromPos: () => syncFromPosNow(),
  },
};
