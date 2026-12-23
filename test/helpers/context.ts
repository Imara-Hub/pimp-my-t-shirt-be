import type { GraphQLContext, StaffPrincipal } from '../../src/graphql/context.js';
import { createLoaders } from '../../src/graphql/loaders.js';
import { logger } from '../../src/lib/logger.js';
import type { StaffRole } from '../../src/shared/roles.js';

export function principal(
  role: StaffRole,
  overrides: Partial<StaffPrincipal> = {},
): StaffPrincipal {
  return { id: '0000000000000000000000aa', role, mustChangePassword: false, ...overrides };
}

/** A GraphQL context for calling a schema directly (no HTTP). */
export function testContext(
  staff: StaffPrincipal | null,
  authError: GraphQLContext['authError'] = null,
): GraphQLContext {
  return {
    requestId: 'test-request',
    log: logger,
    staff,
    authError,
    http: {
      ip: '127.0.0.1',
      userAgent: 'vitest',
      refreshToken: null,
      setRefreshCookie: () => undefined,
      clearRefreshCookie: () => undefined,
    },
    loaders: createLoaders(),
  };
}
