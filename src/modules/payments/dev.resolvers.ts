import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { notFound } from '../../graphql/errors.js';
import { getPayments } from '../../providers/payment/index.js';
import { MOCK_SIGNATURE_HEADER, MockPaymentProvider } from '../../providers/payment/mock.js';
import { byPublicCode } from '../orders/service.js';
import { PaymentModel, type PaymentRecord } from './model.js';
import { checkPendingPayments } from './service.js';

/** Development and test only: merged into the schema only when NODE_ENV is not production. */
export const paymentsDevResolvers: Resolvers = {
  Mutation: {
    devSimulatePayment: async (_p, { input }) => {
      const provider = getPayments();
      if (!(provider instanceof MockPaymentProvider)) throw notFound('Mock gateway');
      const order = await byPublicCode(input.publicCode);
      const payment = await PaymentModel.findOne({
        orderId: order._id,
        providerReference: { $ne: null },
      })
        .sort({ createdAt: -1 })
        .lean<PaymentRecord>();
      if (!payment?.providerReference) throw notFound('Payment');
      const hook = await provider.simulate(payment.providerReference, input.outcome, {
        amount: input.amount ?? undefined,
        currency: input.currency ?? undefined,
        eventId: input.eventId ?? undefined,
      });
      return {
        url: `/webhooks/payments/${provider.name}`,
        signatureHeader: MOCK_SIGNATURE_HEADER,
        signature: hook.signature,
        body: hook.body,
        eventId: (JSON.parse(hook.body) as { eventId: string }).eventId,
      };
    },
    devCheckPendingPayments: async () => (await checkPendingPayments()).checked,
  },
};
