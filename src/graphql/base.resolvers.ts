import { checkHealth } from '../http/health.js';
import type { Resolvers } from './generated/resolvers-types.js';

export const baseResolvers: Resolvers = {
  Query: {
    health: async () => {
      const report = await checkHealth();
      return {
        status: report.ok ? 'OK' : 'ERROR',
        db: report.dbUp ? 'UP' : 'DOWN',
        uptimeSeconds: report.uptimeSeconds,
        time: report.time,
      };
    },
  },
};
