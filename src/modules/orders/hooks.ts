import type { ClientSession } from 'mongoose';
import type { OrderStatus } from '../../shared/orders.js';
import type { OrderRecord } from './model.js';

/**
 * Called inside the transaction of every order status change, with the order as it is afterwards.
 * Lets other modules (live sessions) react without orders depending on them.
 */
export type OrderMovedHandler = (
  order: OrderRecord,
  from: OrderStatus,
  session: ClientSession,
) => Promise<void>;

const handlers: OrderMovedHandler[] = [];

export function onOrderMoved(handler: OrderMovedHandler): void {
  if (!handlers.includes(handler)) handlers.push(handler);
}

export async function orderMoved(
  order: OrderRecord,
  from: OrderStatus,
  session: ClientSession,
): Promise<void> {
  for (const handler of handlers) await handler(order, from, session);
}
