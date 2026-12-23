import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import { publicUrlOf } from '../uploads/service.js';
import type { ShopSettingsRecord } from './model.js';
import * as settingsService from './service.js';

const logoFields = {
  logoUrl: (s: ShopSettingsRecord) => publicUrlOf(s.logoKey),
  logoThumbnailUrl: (s: ShopSettingsRecord) => publicUrlOf(s.logoThumbnailKey),
};

export const settingsResolvers: Resolvers = {
  Query: {
    // ShopInfo only declares the public fields, so the rest of the document never reaches the client.
    shop: () => settingsService.getSettings(),
    shopSettings: () => settingsService.getSettings(),
  },
  ShopInfo: logoFields,
  ShopSettings: {
    ...logoFields,
    logoUploadId: (s) => s.logoUploadId?.toString() ?? null,
  },
  Mutation: {
    updateShopSettings: (_parent, { input }, ctx) =>
      settingsService.updateSettings(actorFrom(ctx), input),
  },
};
