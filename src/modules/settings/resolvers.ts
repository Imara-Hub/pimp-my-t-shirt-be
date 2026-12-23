import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import * as settingsService from './service.js';

export const settingsResolvers: Resolvers = {
  Query: {
    // ShopInfo only declares the public fields, so the rest of the document never reaches the client.
    shop: () => settingsService.getSettings(),
    shopSettings: () => settingsService.getSettings(),
  },
  Mutation: {
    updateShopSettings: (_parent, { input }, ctx) =>
      settingsService.updateSettings(actorFrom(ctx), input),
  },
};
