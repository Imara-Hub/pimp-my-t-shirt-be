import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import type { ProductRecord } from '../catalogue/model.js';
import { publicUrlOf } from '../uploads/service.js';
import * as content from './service.js';

const present = <T>(v: T | null): v is T => v !== null;

export const contentResolvers: Resolvers = {
  Query: {
    homeBanners: () => content.homeBanners(),
    homeSections: () => content.homeSections(),
    infoPage: (_p, { key }) => content.publishedInfoPage(key),
    infoPages: () => content.publishedInfoPages(),
    contentBanners: () => content.listBanners(),
    contentHomeSections: () => content.listHomeSections(),
    contentInfoPages: () => content.listInfoPages(),
  },
  Mutation: {
    createBanner: (_p, { input }, ctx) => content.createBanner(actorFrom(ctx), input),
    updateBanner: (_p, { id, input }, ctx) => content.updateBanner(actorFrom(ctx), id, input),
    deleteBanner: (_p, { id }, ctx) => content.deleteBanner(actorFrom(ctx), id),
    createHomeSection: (_p, { input }, ctx) => content.createHomeSection(actorFrom(ctx), input),
    updateHomeSection: (_p, { id, input }, ctx) =>
      content.updateHomeSection(actorFrom(ctx), id, input),
    deleteHomeSection: (_p, { id }, ctx) => content.deleteHomeSection(actorFrom(ctx), id),
    saveInfoPage: (_p, { key, input }, ctx) => content.saveInfoPage(actorFrom(ctx), key, input),
  },
  Banner: {
    id: (b) => b._id.toString(),
    imageUrl: (b) => publicUrlOf(b.imageKey)!,
    imageThumbnailUrl: (b) => publicUrlOf(b.imageThumbnailKey)!,
    mobileImageUrl: (b) => publicUrlOf(b.mobileImageKey),
    mobileImageThumbnailUrl: (b) => publicUrlOf(b.mobileImageThumbnailKey),
    imageUploadId: (b) => b.imageUploadId.toString(),
    mobileImageUploadId: (b) => b.mobileImageUploadId?.toString() ?? null,
    showing: (b) => content.bannerShowing(b),
  },
  HomeSection: {
    id: (s) => s._id.toString(),
    products: async (s, _args, ctx): Promise<ProductRecord[]> =>
      s.visibleProducts ??
      (
        await Promise.all(
          s.productIds.map((id) => ctx.loaders.publicProductById.load(id.toString())),
        )
      ).filter(present),
    chosenProducts: async (s, _args, ctx) =>
      (
        await Promise.all(s.productIds.map((id) => ctx.loaders.productById.load(id.toString())))
      ).filter(present),
  },
  InfoPage: {
    imageUrl: (p) => publicUrlOf(p.imageKey),
    imageThumbnailUrl: (p) => publicUrlOf(p.imageThumbnailKey),
    imageUploadId: (p) => p.imageUploadId?.toString() ?? null,
  },
};
