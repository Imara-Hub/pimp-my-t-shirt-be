import { requestMeta as meta } from '../../graphql/context.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as cart from '../cart/service.js';
import { actorFrom } from '../../graphql/require-staff.js';
import * as live from './service.js';

export const liveResolvers: Resolvers = {
  Query: {
    liveSessions: (_p, args) => live.listLiveSessions(args),
    liveSession: (_p, { id }) => live.getLiveSession(id),
    liveLink: (_p, { code }) => live.liveLink(code),
    currentLive: () => live.currentLive(),
  },
  Mutation: {
    createLiveSession: (_p, { input }, ctx) => live.createLiveSession(actorFrom(ctx), input),
    updateLiveSession: (_p, { id, input }, ctx) =>
      live.updateLiveSession(actorFrom(ctx), id, input),
    setLiveSessionStatus: (_p, { id, status }, ctx) =>
      live.setLiveSessionStatus(actorFrom(ctx), id, status),
    openLiveLink: (_p, { code }, ctx) => live.openLiveLink(code, meta(ctx)),
    setCartLiveSession: async (_p, { token, code }, ctx) =>
      cart.quoteCartRecord(await cart.setCartLiveSession(token, code, meta(ctx))),
  },
  LiveSession: {
    id: (s) => s._id.toHexString(),
    products: (s, _a, ctx) => ctx.loaders.liveProductsBySessionId.load(s._id.toHexString()),
    results: (s) => live.liveResults(s),
  },
  LiveSessionProduct: {
    // Session products are checked to exist; products are never deleted.
    product: async (p, _a, ctx) => (await ctx.loaders.productById.load(p.productId.toHexString()))!,
    left: (p) => live.liveLeft(p),
  },
  LiveLink: {
    code: (l) => l.session.code,
    title: (l) => l.session.title,
    status: (l) => l.session.status,
    startsAt: (l) => l.session.startsAt,
    endsAt: (l) => l.session.endsAt,
    payOnDeliveryEnabled: (l) => l.session.payOnDeliveryEnabled,
    offers: (l) => l.products,
  },
  LiveOffer: {
    maxPerBuyer: (o) => o.live.maxPerBuyer,
  },
  CartLine: {
    live: (l) => l.live,
  },
  CartQuote: {
    liveCode: (q) => q.live?.session.code ?? null,
  },
  // Orders placed before Feature 14 have no `live` field (lean reads skip defaults).
  OrderLine: {
    live: (l) => l.live ?? false,
  },
  PublicOrderLine: {
    live: (l) => l.live ?? false,
  },
  Order: {
    liveSession: (o) =>
      o.liveSessionId ? live.getLiveSession(o.liveSessionId.toHexString()) : null,
  },
};
