import type { Resolvers } from '../graphql/generated/resolvers-types.js';
import { auditResolvers } from './audit/resolvers.js';
import { authResolvers } from './auth/resolvers.js';
import { catalogueResolvers } from './catalogue/resolvers.js';
import { customersDevResolvers } from './customers/dev.resolvers.js';
import { cartResolvers } from './cart/resolvers.js';
import { ordersResolvers } from './orders/resolvers.js';
import { customersResolvers } from './customers/resolvers.js';
import { deliveryDevResolvers } from './delivery/dev.resolvers.js';
import { deliveryResolvers } from './delivery/resolvers.js';
import { settingsResolvers } from './settings/resolvers.js';
import { staffResolvers } from './staff/resolvers.js';
import { stockResolvers } from './stock/resolvers.js';
import { uploadsResolvers } from './uploads/resolvers.js';
import { paymentsResolvers } from './payments/resolvers.js';
import { discountsResolvers } from './discounts/resolvers.js';
import { liveResolvers } from './live/resolvers.js';
import { reportsResolvers } from './reports/resolvers.js';
import { customOrdersResolvers } from './custom-orders/resolvers.js';
import { contentResolvers } from './content/resolvers.js';
import { dashboardResolvers } from './dashboard/resolvers.js';
import { notificationsResolvers } from './notifications/resolvers.js';
import { notificationsDevResolvers } from './notifications/dev.resolvers.js';
import { paymentsDevResolvers } from './payments/dev.resolvers.js';
import { posDevResolvers } from './pos/dev.resolvers.js';
import { posResolvers } from './pos/resolvers.js';

/** Resolvers of every feature module. Each module adds its own here; its schema.graphql is found automatically. */
export const moduleResolvers: Resolvers[] = [
  authResolvers,
  staffResolvers,
  auditResolvers,
  settingsResolvers,
  uploadsResolvers,
  catalogueResolvers,
  stockResolvers,
  customersResolvers,
  deliveryResolvers,
  cartResolvers,
  ordersResolvers,
  paymentsResolvers,
  notificationsResolvers,
  liveResolvers,
  discountsResolvers,
  reportsResolvers,
  customOrdersResolvers,
  contentResolvers,
  dashboardResolvers,
  posResolvers,
];

/**
 * Development and test only (`dev.graphql` files): never part of the production schema. They stand
 * in for flows that do not exist yet (e.g. SMS codes before checkout), so Postman can try them.
 */
export const devModuleResolvers: Resolvers[] = [
  customersDevResolvers,
  deliveryDevResolvers,
  paymentsDevResolvers,
  notificationsDevResolvers,
  posDevResolvers,
];
