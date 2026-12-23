import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { actorFrom } from '../../graphql/require-staff.js';
import * as staffService from './service.js';

export const staffResolvers: Resolvers = {
  Query: {
    staffMembers: (_parent, args) => staffService.listStaff(args),
    staffMember: (_parent, { id }) => staffService.getStaff(id),
  },
  Mutation: {
    createStaff: (_parent, { input }, ctx) => staffService.createStaff(actorFrom(ctx), input),
    updateStaffRole: (_parent, { id, role }, ctx) =>
      staffService.updateStaffRole(actorFrom(ctx), id, role),
    disableStaff: (_parent, { id }, ctx) => staffService.disableStaff(actorFrom(ctx), id),
    enableStaff: (_parent, { id }, ctx) => staffService.enableStaff(actorFrom(ctx), id),
    resetStaffPassword: (_parent, { id }, ctx) =>
      staffService.resetStaffPassword(actorFrom(ctx), id),
  },
  Staff: {
    id: (staff) => staff._id.toString(),
  },
};
