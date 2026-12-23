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

/**
 * Called inside the transaction before an order changes status (the order as it is now). A guard
 * throws to refuse the change, e.g. a custom order cannot be packed before it is printed.
 */
export type OrderMovingGuard = (
  order: OrderRecord,
  to: OrderStatus,
  session: ClientSession,
) => Promise<void>;

const guards: OrderMovingGuard[] = [];

export function onOrderMoving(guard: OrderMovingGuard): void {
  if (!guards.includes(guard)) guards.push(guard);
}

export async function orderMoving(
  order: OrderRecord,
  to: OrderStatus,
  session: ClientSession,
): Promise<void> {
  for (const guard of guards) await guard(order, to, session);
}

/**
 * Asked before a payment that arrived after the hold brings an EXPIRED order back (spec 6). Any
 * check answering false keeps it EXPIRED and the money becomes REFUND_DUE (e.g. a custom order
 * that was re-quoted meanwhile).
 */
export type OrderReviveCheck = (order: OrderRecord, session: ClientSession) => Promise<boolean>;

const reviveChecks: OrderReviveCheck[] = [];

export function onOrderRevive(check: OrderReviveCheck): void {
  if (!reviveChecks.includes(check)) reviveChecks.push(check);
}

export async function mayReviveOrder(order: OrderRecord, session: ClientSession): Promise<boolean> {
  for (const check of reviveChecks) if (!(await check(order, session))) return false;
  return true;
}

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
