import { AppError } from '../../graphql/errors.js';
import { paymentsAvailable } from '../../providers/payment/index.js';
import { smsAvailable } from '../../providers/sms/index.js';
import { ErrorCode } from '../../shared/error-codes.js';

/**
 * Which ways to pay exist right now, from the configured providers (not from shop settings):
 * - pay on delivery / at pickup needs the SMS code, so it needs an SMS gateway;
 * - online payment needs a payment gateway.
 * With neither, orders are closed: the shop shows its catalogue only.
 */
export interface OrderingStatus {
  ordersOpen: boolean;
  onlinePayment: boolean;
  payOnDelivery: boolean;
}

export function orderingStatus(): OrderingStatus {
  const onlinePayment = paymentsAvailable();
  const payOnDelivery = smsAvailable();
  return { ordersOpen: onlinePayment || payOnDelivery, onlinePayment, payOnDelivery };
}

export const ordersClosed = () => new AppError(ErrorCode.ORDERS_CLOSED, 'Orders are not open yet');

/** Custom DTF orders are paid online only: ORDERS_CLOSED until the payment gateway is in. */
export function requireOnlinePayment(): void {
  if (!orderingStatus().onlinePayment) throw ordersClosed();
}

/** Throws ORDERS_CLOSED unless some way to pay exists. */
export function requireOrdersOpen(): void {
  if (!orderingStatus().ordersOpen) throw ordersClosed();
}
