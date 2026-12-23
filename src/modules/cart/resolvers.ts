import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import type { GraphQLContext } from '../../graphql/context.js';
import { publicUrlOf } from '../uploads/service.js';
import type { CartRecord } from './model.js';
import * as cart from './service.js';

const meta = (ctx: GraphQLContext) => ({ ip: ctx.http.ip });
const quoted = async (record: Promise<CartRecord>) => cart.quoteCartRecord(await record);

export const cartResolvers: Resolvers = {
  Query: {
    quoteCart: (_p, { token }) => cart.quoteCart(token),
  },
  Mutation: {
    createCart: async (_p, _args, ctx) => {
      const created = await cart.createCart(meta(ctx));
      return { token: created.token, quote: await cart.quoteCartRecord(created.cart) };
    },
    addCartItem: (_p, { token, input }, ctx) => quoted(cart.addCartItem(token, input, meta(ctx))),
    setCartItemQuantity: (_p, { token, input }, ctx) =>
      quoted(cart.setCartItemQuantity(token, input, meta(ctx))),
    removeCartItem: (_p, { token, variantId }, ctx) =>
      quoted(cart.removeCartItem(token, variantId, meta(ctx))),
    setCartDelivery: (_p, { token, input }, ctx) =>
      quoted(cart.setCartDelivery(token, input, meta(ctx))),
    acceptCartChanges: (_p, { token }, ctx) => quoted(cart.acceptCartChanges(token, meta(ctx))),
  },
  CartQuote: {
    expiresAt: (q) => q.cart.expiresAt,
  },
  CartLine: {
    variantId: (l) => l.line.variantId.toHexString(),
    quantity: (l) => l.line.quantity,
    seenUnitPrice: (l) => l.line.seenUnitPrice,
    sku: (l) => l.view?.variant.sku ?? null,
    size: (l) => l.view?.variant.size ?? null,
    productName: (l) => l.view?.product.name ?? null,
    productSlug: (l) => (l.view?.sellable ? l.view.product.slug : null),
    colourName: (l) => colourOf(l)?.name ?? null,
    colourHex: (l) => colourOf(l)?.hex ?? null,
    thumbnailUrl: (l) => publicUrlOf(colourOf(l)?.photos[0]?.thumbnailKey ?? null),
  },
  CartIssue: {
    variantId: (i) => i.variantId?.toHexString() ?? null,
  },
};

function colourOf(l: cart.CartQuoteLine) {
  const view = l.view;
  return view?.product.colours.find((c) => c._id.equals(view.variant.colourId)) ?? null;
}
