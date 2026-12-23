import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { requestMeta as meta } from '../../graphql/context.js';
import * as payments from './service.js';

export const paymentsResolvers: Resolvers = {
  Query: {
    paymentIssues: (_p, args) => payments.paymentIssues(args),
    refundDueOrders: (_p, args) => payments.refundDueOrders(args),
  },
  Mutation: {
    retryOrderPayment: (_p, { input }, ctx) => payments.retryOrderPayment(input, meta(ctx)),
  },
  PublicOrder: {
    canRetryPayment: (o) => payments.canRetryPayment(o),
  },
  Order: {
    payments: (o) => payments.paymentsOfOrder(o._id),
  },
  Payment: {
    id: (p) => p._id.toHexString(),
    orderId: (p) => p.orderId.toHexString(),
    reportedAmount: (p) => p.reported?.amount ?? null,
    reportedCurrency: (p) => p.reported?.currency ?? null,
  },
};
