import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import { orderingStatus } from '../orders/ordering.js';
import * as delivery from './service.js';

export const deliveryResolvers: Resolvers = {
  Query: {
    deliveryOptions: () => delivery.deliveryOptions(),
    deliveryZones: () => delivery.listZones({ includeInactive: true }),
  },
  Mutation: {
    createDeliveryZone: (_p, { input }, ctx) => delivery.createZone(actorFrom(ctx), input),
    updateDeliveryZone: (_p, { id, input }, ctx) => delivery.updateZone(actorFrom(ctx), id, input),
  },
  DeliveryOptions: {
    pickup: ({ settings }) => ({
      enabled: settings.pickupEnabled,
      address: settings.pickupEnabled ? settings.pickupAddress : null,
      // Paying at pickup needs the SMS code, so also an SMS gateway.
      payAtPickupAvailable:
        settings.pickupEnabled && settings.payOnDeliveryEnabled && orderingStatus().payOnDelivery,
    }),
    freeDeliveryMinAmount: ({ settings }) => settings.freeDeliveryMinAmount,
  },
  DeliveryQuote: {
    zoneId: (q) => q.zone?._id.toHexString() ?? null,
  },
  DeliveryZone: {
    id: (z) => z._id.toString(),
    payOnDeliveryAvailable: async (z, _args, ctx) =>
      z.payOnDelivery && (await ctx.loaders.settings.load('shop')).payOnDeliveryEnabled,
  },
};
