import type { Resolvers } from '../graphql/generated/resolvers-types.js';
import { auditResolvers } from './audit/resolvers.js';
import { authResolvers } from './auth/resolvers.js';
import { catalogueResolvers } from './catalogue/resolvers.js';
import { settingsResolvers } from './settings/resolvers.js';
import { staffResolvers } from './staff/resolvers.js';
import { stockResolvers } from './stock/resolvers.js';
import { uploadsResolvers } from './uploads/resolvers.js';

/** Resolvers of every feature module. Each module adds its own here; its schema.graphql is found automatically. */
export const moduleResolvers: Resolvers[] = [
  authResolvers,
  staffResolvers,
  auditResolvers,
  settingsResolvers,
  uploadsResolvers,
  catalogueResolvers,
  stockResolvers,
];
