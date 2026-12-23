import { type ClientSession } from 'mongoose';
import { z } from 'zod';
import { notFound } from '../../graphql/errors.js';
import { keysetAfterFilter, toKeysetConnection, type Connection } from '../../lib/pagination.js';
import { normalizeTzMobile, zTzMobile } from '../../lib/phone.js';
import { escapeRegex } from '../../lib/regex.js';
import { parseInput, toObjectId } from '../../lib/validate.js';
import { zEmail, zPageArgs } from '../../shared/schemas.js';
import { CustomerModel, type CustomerRecord } from './model.js';

const CustomerFromOrder = z
  .object({
    phone: zTzMobile,
    name: z.string().trim().min(1).max(100),
    email: zEmail.nullish(),
    /** When the order was placed (defaults to now). */
    at: z.date().optional(),
  })
  .strict();
export type CustomerFromOrder = z.input<typeof CustomerFromOrder>;

/**
 * Creates or updates the customer for an order, inside the order's transaction (Feature 10 calls it
 * from placeOrder). One customer per phone: the latest name and email win; the order count goes up.
 * Parallel orders from one phone conflict on the same document and are retried by the transaction,
 * so they still make one customer.
 */
export async function recordCustomerFromOrder(
  rawInput: CustomerFromOrder,
  session: ClientSession,
): Promise<CustomerRecord> {
  const input = parseInput(CustomerFromOrder, rawInput);
  const at = input.at ?? new Date();
  return CustomerModel.findOneAndUpdate(
    { phone: input.phone },
    {
      $set: { name: input.name, ...(input.email ? { email: input.email } : {}) },
      $max: { lastOrderAt: at },
      $min: { firstOrderAt: at },
      $inc: { orderCount: 1 },
    },
    { upsert: true, returnDocument: 'after', session },
  ).lean<CustomerRecord>();
}

const ListArgs = zPageArgs.extend({ search: z.string().trim().min(1).max(100).nullish() }).strict();

const SORT = { field: 'lastOrderAt', direction: -1 } as const;
const SORT_KEY = 'CUSTOMERS';

/**
 * Staff list, most recent buyers first. `search` is a phone number (any local form, matched
 * exactly), or part of a name (any case).
 */
export async function listCustomers(rawArgs: unknown): Promise<Connection<CustomerRecord>> {
  const args = parseInput(ListArgs, rawArgs);
  const filter: Record<string, unknown> = {};
  if (args.search) {
    const phone = normalizeTzMobile(args.search);
    if (phone) filter.phone = phone;
    else filter.name = { $regex: escapeRegex(args.search), $options: 'i' };
  }
  Object.assign(filter, keysetAfterFilter(SORT, SORT_KEY, args.after));
  const rows = await CustomerModel.find(filter)
    .sort({ lastOrderAt: -1, _id: -1 })
    .limit(args.first + 1)
    .lean<CustomerRecord[]>();
  return toKeysetConnection(rows, args.first, SORT_KEY, (c) => c.lastOrderAt);
}

export async function getCustomer(rawId: unknown): Promise<CustomerRecord> {
  const customer = await CustomerModel.findById(toObjectId(rawId)).lean<CustomerRecord>();
  if (!customer) throw notFound('Customer');
  return customer;
}
