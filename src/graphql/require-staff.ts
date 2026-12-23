import { AppError } from './errors.js';
import { ErrorCode } from '../shared/error-codes.js';
import type { Actor } from '../modules/audit/service.js';
import type { GraphQLContext, StaffPrincipal } from './context.js';

/** The caller inside a @staff resolver. The guard already checked it; this only narrows the type. */
export function requireStaff(ctx: GraphQLContext): StaffPrincipal {
  if (!ctx.staff) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
  return ctx.staff;
}

export type StaffActor = Extract<Actor, { type: 'STAFF' }>;

/** The caller as the actor of an audited change: who, with which role, in which request. */
export function actorFrom(ctx: GraphQLContext): StaffActor {
  const staff = requireStaff(ctx);
  return { type: 'STAFF', staffId: staff.id, role: staff.role, requestId: ctx.requestId };
}
