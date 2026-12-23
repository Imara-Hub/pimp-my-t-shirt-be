import { actorFrom } from '../../graphql/require-staff.js';
import { requestMeta as meta } from '../../graphql/context.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as cart from '../cart/service.js';
import * as discounts from './service.js';

export const discountsResolvers: Resolvers = {
  Query: {
    discountCodes: (_p, args) => discounts.listDiscounts(args),
    discountCode: (_p, { id }) => discounts.getDiscount(id),
  },
  Mutation: {
    createDiscountCode: (_p, { input }, ctx) => discounts.createDiscount(actorFrom(ctx), input),
    updateDiscountCode: (_p, { id, input }, ctx) =>
      discounts.updateDiscount(actorFrom(ctx), id, input),
    setCartDiscount: async (_p, { token, code }, ctx) =>
      cart.quoteCartRecord(await cart.setCartDiscount(token, code, meta(ctx))),
  },
  DiscountCode: {
    id: (d) => d._id.toHexString(),
  },
  Order: {
    discountCode: (o) => o.discountCode ?? null,
  },
  PublicOrder: {
    discountCode: (o) => o.discountCode ?? null,
  },
};
