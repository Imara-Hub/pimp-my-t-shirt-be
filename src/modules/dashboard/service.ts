import { shopDay } from '../../lib/dates.js';
import { CustomOrderStatus, CustomPaymentStatus } from '../../shared/custom-orders.js';
import { OrderStatus, PaymentStatus } from '../../shared/orders.js';
import { CustomOrderModel } from '../custom-orders/model.js';
import { liveSessionNow } from '../live/service.js';
import type { LiveSessionRecord } from '../live/model.js';
import { OrderModel } from '../orders/model.js';
import { salesReport, type SalesRow } from '../reports/service.js';
import { countLowStock } from '../stock/service.js';

/**
 * The dashboard home: what needs doing now. Each part is its own query, run only when asked for
 * (and only for the roles allowed to see it, see schema.graphql). Every count uses an index.
 */

const countOrders = (status: OrderStatus) => OrderModel.countDocuments({ status });

export async function orderCounts() {
  const [pending, toPack, packed, readyForPickup, shipped, deliveryFailed] = await Promise.all([
    countOrders(OrderStatus.PENDING),
    countOrders(OrderStatus.CONFIRMED),
    countOrders(OrderStatus.PACKED),
    countOrders(OrderStatus.READY_FOR_PICKUP),
    countOrders(OrderStatus.SHIPPED),
    countOrders(OrderStatus.DELIVERY_FAILED),
  ]);
  return { pending, toPack, packed, readyForPickup, shipped, deliveryFailed };
}

export const refundDueCount = (): Promise<number> =>
  OrderModel.countDocuments({ paymentStatus: PaymentStatus.REFUND_DUE });

export const lowStockCount = (): Promise<number> => countLowStock();

export async function customOrderCounts() {
  const [toQuote, waitingForBuyer, waitingForDeposit, toPrint, printing] = await Promise.all([
    CustomOrderModel.countDocuments({
      status: { $in: [CustomOrderStatus.SUBMITTED, CustomOrderStatus.CHANGES_REQUESTED] },
    }),
    CustomOrderModel.countDocuments({ status: CustomOrderStatus.QUOTED }),
    CustomOrderModel.countDocuments({
      status: CustomOrderStatus.APPROVED,
      paymentStatus: CustomPaymentStatus.UNPAID,
    }),
    CustomOrderModel.countDocuments({
      status: CustomOrderStatus.APPROVED,
      paymentStatus: CustomPaymentStatus.PAID_TO_ORDER,
    }),
    CustomOrderModel.countDocuments({ status: CustomOrderStatus.IN_PRINTING }),
  ]);
  return { toQuote, waitingForBuyer, waitingForDeposit, toPrint, printing };
}

/** Today's totals (shop day), exactly as the sales report gives them. */
export async function todaySales(now = new Date()): Promise<SalesRow> {
  const today = shopDay(now);
  const tomorrow = shopDay(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  return (await salesReport({ from: today, to: tomorrow }, 'CHANNEL')).totals;
}

export const liveNow = (): Promise<LiveSessionRecord | null> => liveSessionNow();
