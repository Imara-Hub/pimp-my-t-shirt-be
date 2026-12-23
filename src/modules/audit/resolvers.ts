import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as auditService from './service.js';

export const auditResolvers: Resolvers = {
  Query: {
    auditLog: (_parent, args) => auditService.listAudit(args),
  },
  AuditEntry: {
    id: (entry) => entry._id.toString(),
    at: (entry) => entry.createdAt,
    actor: (entry, _args, ctx) =>
      entry.actorId ? ctx.loaders.staffById.load(entry.actorId.toString()) : null,
  },
};
