import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { sendPosCalls } from './call-runner.js';

/** Development and test only: merged into the schema only when NODE_ENV is not production. */
export const posDevResolvers: Resolvers = {
  Mutation: {
    devSendPosCalls: () => sendPosCalls(),
  },
};
