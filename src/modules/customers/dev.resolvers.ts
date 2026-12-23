import { languageOf } from '../../shared/localized.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { zTzMobile } from '../../lib/phone.js';
import { withTransaction } from '../../lib/transactions.js';
import { parseInput } from '../../lib/validate.js';
import { ConsoleSms, getSms } from '../../providers/sms/index.js';
import * as confirmation from './confirmation.js';
import { recordCustomerFromOrder } from './service.js';

/** Development and test only: merged into the schema only when NODE_ENV is not production. */
export const customersDevResolvers: Resolvers = {
  Query: {
    devSmsInbox: (_parent, { phone }) => {
      const to = parseInput(z.object({ phone: zTzMobile }), { phone }).phone;
      const sms = getSms();
      return sms instanceof ConsoleSms ? sms.inbox(to) : [];
    },
  },
  Mutation: {
    devStartPhoneConfirmation: async (_parent, { phone, language }) => {
      const started = await withTransaction((session) =>
        confirmation.createPhoneConfirmation(
          {
            phone,
            purpose: 'ORDER',
            reference: `dev-${randomUUID()}`,
            language: languageOf(language),
          },
          session,
        ),
      );
      await confirmation.sendPhoneCode(started.confirmation, started.code);
      return started.confirmation;
    },
    devResendPhoneCode: (_parent, { id }) => confirmation.resendPhoneCode(id),
    devCheckPhoneCode: (_parent, { id, code }) => confirmation.checkPhoneCode(id, code),
    devRecordCustomer: (_parent, { input }) =>
      withTransaction((session) => recordCustomerFromOrder(input, session)),
  },
  DevPhoneConfirmation: {
    id: (c) => c._id.toString(),
  },
};
