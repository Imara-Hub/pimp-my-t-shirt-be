import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as dashboard from './service.js';

export const dashboardResolvers: Resolvers = {
  Query: {
    // Each part is worked out by its own resolver, only when asked for.
    dashboardSummary: () => ({}),
  },
  DashboardSummary: {
    orders: () => dashboard.orderCounts(),
    refundDue: () => dashboard.refundDueCount(),
    lowStock: () => dashboard.lowStockCount(),
    customOrders: () => dashboard.customOrderCounts(),
    today: () => dashboard.todaySales(),
    liveNow: () => dashboard.liveNow(),
  },
};
