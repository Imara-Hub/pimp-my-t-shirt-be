import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as customers from './service.js';

export const customersResolvers: Resolvers = {
  Query: {
    customers: (_parent, args) => customers.listCustomers(args),
    customer: (_parent, { id }) => customers.getCustomer(id),
  },
  Customer: {
    id: (c) => c._id.toString(),
  },
};
