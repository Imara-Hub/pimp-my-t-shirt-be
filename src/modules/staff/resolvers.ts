import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import { requireStaff } from '../../graphql/require-staff.js';
import * as staffService from './service.js';

export const staffResolvers: Resolvers = {
  Query: {
    staffMembers: (_parent, args) => staffService.listStaff(args),
    staffMember: (_parent, { id }) => staffService.getStaff(id),
  },
  Mutation: {
    createStaff: (_parent, { input }, ctx) => staffService.createStaff(requireStaff(ctx).id, input),
    updateStaffRole: (_parent, { id, role }, ctx) =>
      staffService.updateStaffRole(requireStaff(ctx).id, id, role),
    disableStaff: (_parent, { id }, ctx) => staffService.disableStaff(requireStaff(ctx).id, id),
    enableStaff: (_parent, { id }, ctx) => staffService.enableStaff(requireStaff(ctx).id, id),
    resetStaffPassword: (_parent, { id }, ctx) =>
      staffService.resetStaffPassword(requireStaff(ctx).id, id),
  },
  Staff: {
    id: (staff) => staff._id.toString(),
  },
};
