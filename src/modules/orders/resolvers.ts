import { languageOf } from '../../shared/localized.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { requestMeta as meta } from '../../graphql/context.js';
import { staffWho } from '../../graphql/loaders.js';
import { actorFrom } from '../../graphql/require-staff.js';
import { formatGrouped } from '../../lib/codes.js';
import { OrderStatus } from '../../shared/orders.js';
import type { OrderRecord } from './model.js';
import { orderingStatus } from './ordering.js';
import * as processing from './processing.js';
import * as orders from './service.js';

const pending = (o: OrderRecord) => o.status === OrderStatus.PENDING;

const shared = {
  publicCode: (o: OrderRecord) => formatGrouped(o.publicCode),
  holdExpiresAt: (o: OrderRecord) => (pending(o) ? o.holdExpiresAt : null),
};

export const ordersResolvers: Resolvers = {
  Query: {
    ordering: () => orderingStatus(),
    trackOrder: (_p, { publicCode, phone }, ctx) => orders.trackOrder(publicCode, phone, meta(ctx)),
    order: (_p, { id }) => orders.getOrder(id),
    orderByNumber: (_p, { number }) => orders.getOrderByNumber(number),
    orders: (_p, { first, after, filter }) => processing.listOrders({ first, after, ...filter }),
  },
  Mutation: {
    placeOrder: (_p, { input }, ctx) =>
      orders.placeOrder({ ...input, language: languageOf(input.language) }, meta(ctx)),
    confirmOrderPhone: (_p, { publicCode, code }, ctx) =>
      orders.confirmOrderPhone(publicCode, code, meta(ctx)),
    resendOrderCode: (_p, { publicCode, phone }, ctx) =>
      orders.resendOrderCode(publicCode, phone, meta(ctx)),
    updateOrderStatus: (_p, { id, input }, ctx) =>
      processing.updateOrderStatus(actorFrom(ctx), id, input),
    updateOrderCourier: (_p, { id, input }, ctx) =>
      processing.updateOrderCourier(actorFrom(ctx), id, input),
    addOrderNote: (_p, { id, text }, ctx) => processing.addOrderNote(actorFrom(ctx), id, text),
    cancelOrder: (_p, { id, reason }, ctx) => processing.cancelOrder(actorFrom(ctx), id, reason),
    restockReturnedOrder: (_p, { id, input }, ctx) =>
      processing.restockReturnedOrder(actorFrom(ctx), id, input ?? {}),
  },
  PublicOrder: {
    ...shared,
    customerName: (o) => o.customer.name,
    phoneConfirmationRequired: (o) => o.phoneConfirmationId !== null && pending(o),
  },
  Order: {
    ...shared,
    id: (o) => o._id.toHexString(),
    customerId: (o) => o.customerId.toHexString(),
    amountDue: (o) => Math.max(0, o.total - o.amountPaid),
  },
  OrderNote: {
    id: (n) => n._id.toHexString(),
    by: staffWho,
  },
  OrderCollection: {
    id: (c) => c._id.toHexString(),
    by: staffWho,
  },
  OrderRefund: {
    id: (r) => r._id.toHexString(),
    by: staffWho,
  },
  OrderRestock: {
    variantId: (r) => r.variantId.toHexString(),
    by: staffWho,
  },
  OrderLine: {
    variantId: (l) => l.variantId.toHexString(),
    productId: (l) => l.productId.toHexString(),
  },
  Customer: {
    orders: (c) => orders.ordersOfCustomer(c._id),
  },
};
