import type { StaffRole } from '../shared/roles.js';
import { logger, type Logger } from '../lib/logger.js';
import { resolveRequestId, currentRequestId } from '../lib/request-context.js';

/** The logged-in staff member. Always null until admin login exists (Feature 2). */
export interface StaffPrincipal {
  id: string;
  role: StaffRole;
}

export interface GraphQLContext {
  requestId: string;
  log: Logger;
  staff: StaffPrincipal | null;
}

/** `requestId` is the one the HTTP middleware put on the response (also sent as X-Request-Id). */
export function buildContext(requestId?: string): GraphQLContext {
  requestId ??= currentRequestId() ?? resolveRequestId(undefined);
  return { requestId, log: logger.child({ requestId }), staff: null };
}
