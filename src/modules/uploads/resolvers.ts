import { requestMeta } from '../../graphql/context.js';
import type { ImageUploadPurpose, Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import type { PresignedUpload } from '../../providers/storage/types.js';
import * as uploadsService from './service.js';

const headerList = (target: PresignedUpload) =>
  Object.entries(target.headers).map(([name, value]) => ({ name, value }));

export const uploadsResolvers: Resolvers = {
  Query: {
    designDownloadUrl: (_parent, { uploadId }) => uploadsService.designDownloadUrl(uploadId),
  },
  Mutation: {
    requestImageUpload: async (_parent, { input }, ctx) => {
      const target = await uploadsService.requestImageUpload(actorFrom(ctx), input);
      return { ...target, headers: headerList(target) };
    },
    completeImageUpload: (_parent, { uploadId }, ctx) =>
      uploadsService.completeImageUpload(actorFrom(ctx), uploadId),
    requestDesignUpload: async (_parent, { input }, ctx) => {
      const target = await uploadsService.requestDesignUpload(input, requestMeta(ctx));
      return { ...target, headers: headerList(target) };
    },
    completeDesignUpload: (_parent, args, ctx) =>
      uploadsService.completeDesignUpload(args, requestMeta(ctx)),
    requestPreviewUpload: async (_parent, { input }, ctx) => {
      const target = await uploadsService.requestPreviewUpload(actorFrom(ctx), input);
      return { ...target, headers: headerList(target) };
    },
    completePreviewUpload: (_parent, { uploadId }) =>
      uploadsService.completePreviewUpload(uploadId),
  },
  ImageUpload: {
    id: (u) => u._id.toString(),
    // Image uploads only (designs and previews are DesignUpload), whose purposes are the enum's.
    purpose: (u) => u.purpose as ImageUploadPurpose,
    url: (u) => uploadsService.imageUrls(u).url,
    thumbnailUrl: (u) => uploadsService.imageUrls(u).thumbnailUrl,
  },
  DesignUpload: {
    id: (u) => u._id.toString(),
  },
};
