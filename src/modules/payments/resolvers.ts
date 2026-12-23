import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { requestMeta as meta } from '../../graphql/context.js';
import { staffWho } from '../../graphql/loaders.js';
import { actorFrom } from '../../graphql/require-staff.js';
import * as payments from './service.js';

export const paymentsResolvers: Resolvers = {
  Query: {
    paymentIssues: (_p, args) => payments.paymentIssues(args),
    refundDueOrders: (_p, args) => payments.refundDueOrders(args),
  },
  Mutation: {
    recordOrderPayment: (_p, { id, input }, ctx) =>
      payments.recordOrderPayment(actorFrom(ctx), id, input),
    recordOrderRefund: (_p, { id, input }, ctx) =>
      payments.recordOrderRefund(actorFrom(ctx), id, input),
    recordPaymentRefund: (_p, { paymentId, input }, ctx) =>
      payments.recordPaymentRefund(actorFrom(ctx), paymentId, input),
    retryOrderPayment: (_p, { input }, ctx) => payments.retryOrderPayment(input, meta(ctx)),
  },
  PublicOrder: {
    canRetryPayment: (o) => payments.canRetryPayment(o),
  },
  Order: {
    payments: (o, _a, ctx) => ctx.loaders.paymentsByOrderId.load(o._id.toHexString()),
  },
  PaymentRefund: {
    by: staffWho,
  },
  Payment: {
    id: (p) => p._id.toHexString(),
    orderId: (p) => p.orderId.toHexString(),
    reportedAmount: (p) => p.reported?.amount ?? null,
    reportedCurrency: (p) => p.reported?.currency ?? null,
  },
};
