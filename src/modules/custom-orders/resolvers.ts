import { requestMeta as meta } from '../../graphql/context.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import { currentQuote } from './model.js';
import * as custom from './service.js';

export const customOrdersResolvers: Resolvers = {
  Query: {
    customOrders: (_p, { first, after, filter }) =>
      custom.listCustomOrders({ first, after, ...filter }),
    customOrder: (_p, { id }) => custom.getCustomOrder(id),
    trackCustomOrder: (_p, args, ctx) => custom.trackCustomOrder(args, meta(ctx)),
  },
  Mutation: {
    submitCustomOrder: (_p, { input }, ctx) => custom.submitCustomOrder(input, meta(ctx)),
    approveCustomQuote: (_p, { input }, ctx) => custom.approveCustomQuote(input, meta(ctx)),
    requestCustomChanges: (_p, { input }, ctx) => custom.requestCustomChanges(input, meta(ctx)),
    payCustomOrder: (_p, { input }, ctx) => custom.payCustomOrder(input, meta(ctx)),
    quoteCustomOrder: (_p, { id, input }, ctx) =>
      custom.quoteCustomOrder(actorFrom(ctx), id, input),
    updateCustomPrintStatus: (_p, { id, status }, ctx) =>
      custom.updateCustomPrintStatus(actorFrom(ctx), id, status),
    rejectCustomOrder: (_p, { id, reason }, ctx) =>
      custom.rejectCustomOrder(actorFrom(ctx), id, reason),
    cancelCustomOrder: (_p, { id, reason }, ctx) =>
      custom.cancelCustomOrder(actorFrom(ctx), id, reason),
  },
  PublicCustomOrder: {
    quote: (c) => currentQuote(c),
    orderPublicCode: async (c, _a, ctx) =>
      c.orderId
        ? ((await ctx.loaders.orderById.load(c.orderId.toHexString()))?.publicCode ?? null)
        : null,
    amountDue: async (c, _a, ctx) => {
      const order = c.orderId ? await ctx.loaders.orderById.load(c.orderId.toHexString()) : null;
      return order ? Math.max(0, order.total - order.amountPaid) : null;
    },
  },
  CustomOrder: {
    id: (c) => c._id.toHexString(),
    productId: (c) => c.productId.toHexString(),
    colourId: (c) => c.colourId.toHexString(),
    designUploadId: (c) => c.designUploadId.toHexString(),
    units: (c) => c.sizes.reduce((n, s) => n + s.quantity, 0),
    quote: (c) => currentQuote(c),
    order: (c, _a, ctx) => (c.orderId ? ctx.loaders.orderById.load(c.orderId.toHexString()) : null),
  },
  CustomDelivery: {
    zoneId: (d) => d.zoneId?.toHexString() ?? null,
  },
  CustomQuote: {
    preview: (q) => custom.previewLink(q),
  },
  // Orders made before Feature 15 have no designFee or customOrderId (lean reads skip defaults).
  Order: {
    designFee: (o) => o.designFee ?? 0,
    customOrder: (o, _a, ctx) =>
      o.customOrderId ? ctx.loaders.customOrderById.load(o.customOrderId.toHexString()) : null,
  },
  PublicOrder: {
    designFee: (o) => o.designFee ?? 0,
  },
};
