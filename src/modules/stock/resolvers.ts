import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import * as stock from './service.js';

export const stockResolvers: Resolvers = {
  Query: {
    stockMovements: (_parent, args) => stock.listMovements(args),
    lowStock: (_parent, args) => stock.listLowStock(args),
  },
  Mutation: {
    receiveStock: (_p, { input }, ctx) => stock.receiveStock(actorFrom(ctx), input),
    adjustStock: (_p, { input }, ctx) => stock.adjustStock(actorFrom(ctx), input),
    writeOffStock: (_p, { input }, ctx) => stock.writeOffStock(actorFrom(ctx), input),
  },
  StockMovement: {
    id: (m) => m._id.toString(),
    at: (m) => m.createdAt,
    variantId: (m) => m.variantId.toString(),
    productId: (m) => m.productId.toString(),
    reservationId: (m) => m.reservationId?.toString() ?? null,
    actor: (m, _args, ctx) => (m.actorId ? ctx.loaders.staffById.load(m.actorId.toString()) : null),
  },
};
