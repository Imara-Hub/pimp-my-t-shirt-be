import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { requestMeta as meta } from '../../graphql/context.js';
import { formatGrouped } from '../../lib/codes.js';
import { OrderStatus } from '../../shared/orders.js';
import type { OrderRecord } from './model.js';
import * as orders from './service.js';

const language = (l: string | null | undefined) => (l === 'EN' ? 'en' : 'sw');
const pending = (o: OrderRecord) => o.status === OrderStatus.PENDING;

const shared = {
  publicCode: (o: OrderRecord) => formatGrouped(o.publicCode),
  holdExpiresAt: (o: OrderRecord) => (pending(o) ? o.holdExpiresAt : null),
};

export const ordersResolvers: Resolvers = {
  Query: {
    trackOrder: (_p, { publicCode, phone }, ctx) => orders.trackOrder(publicCode, phone, meta(ctx)),
    order: (_p, { id }) => orders.getOrder(id),
    orderByNumber: (_p, { number }) => orders.getOrderByNumber(number),
  },
  Mutation: {
    placeOrder: (_p, { input }, ctx) =>
      orders.placeOrder({ ...input, language: language(input.language) }, meta(ctx)),
    confirmOrderPhone: (_p, { publicCode, code }, ctx) =>
      orders.confirmOrderPhone(publicCode, code, meta(ctx)),
    resendOrderCode: (_p, { publicCode }, ctx) => orders.resendOrderCode(publicCode, meta(ctx)),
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
  },
  OrderLine: {
    variantId: (l) => l.variantId.toHexString(),
    productId: (l) => l.productId.toHexString(),
  },
  Customer: {
    orders: (c) => orders.ordersOfCustomer(c._id),
  },
};
