import { AppError } from './errors.js';
import { ErrorCode } from '../shared/error-codes.js';
import type { GraphQLContext, StaffPrincipal } from './context.js';

/** The caller inside a @staff resolver. The guard already checked it; this only narrows the type. */
export function requireStaff(ctx: GraphQLContext): StaffPrincipal {
  if (!ctx.staff) throw new AppError(ErrorCode.UNAUTHENTICATED, 'Login required');
  return ctx.staff;
}
