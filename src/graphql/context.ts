import type { Request, Response } from 'express';
import { getEnv } from '../config/env.js';
import { createLoaders, type Loaders } from './loaders.js';
import { currentRequestId, resolveRequestId } from '../lib/request-context.js';
import { REFRESH_COOKIE, refreshCookieOptions } from '../modules/auth/cookies.js';
import { resolvePrincipal } from '../modules/auth/service.js';
import type { StaffRole } from '../shared/roles.js';

/** The logged-in staff member, read fresh from the database for this request. */
export interface StaffPrincipal {
  id: string;
  role: StaffRole;
  mustChangePassword: boolean;
}

/** HTTP details resolvers may need, without handing them Express itself. */
export interface HttpAccess {
  ip: string | null;
  userAgent: string | null;
  refreshToken: string | null;
  setRefreshCookie(token: string, expires: Date): void;
  clearRefreshCookie(): void;
}

/** What public services need about the caller: the IP, for per-IP rate limits. */
export interface RequestMeta {
  ip: string | null;
}

export interface GraphQLContext {
  requestId: string;
  // No `log` here: Yoga uses `context.log` as its own logger and would then log every expected
  // client error (BAD_USER_INPUT, FORBIDDEN, ...) at error level. Services use `logger`.
  staff: StaffPrincipal | null;
  /** Why `staff` is null although a token was sent; lets guards answer TOKEN_EXPIRED. */
  authError: 'TOKEN_EXPIRED' | 'INVALID_TOKEN' | null;
  http: HttpAccess;
  loaders: Loaders;
}

const noHttp: HttpAccess = {
  ip: null,
  userAgent: null,
  refreshToken: null,
  setRefreshCookie: () => undefined,
  clearRefreshCookie: () => undefined,
};

function httpAccess(req: Request, res: Response): HttpAccess {
  const env = getEnv();
  const cookies = (req.cookies ?? {}) as Record<string, unknown>;
  const refreshToken = cookies[REFRESH_COOKIE];
  return {
    ip: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
    refreshToken: typeof refreshToken === 'string' && refreshToken ? refreshToken : null,
    setRefreshCookie: (token, expires) => {
      res.cookie(REFRESH_COOKIE, token, refreshCookieOptions(env, expires));
    },
    clearRefreshCookie: () => {
      res.clearCookie(REFRESH_COOKIE, refreshCookieOptions(env));
    },
  };
}

/** `requestId` is the one the HTTP middleware put on the response (also sent as X-Request-Id). */
export async function buildContext(
  options: { requestId?: string; req?: Request; res?: Response } = {},
): Promise<GraphQLContext> {
  const requestId = options.requestId ?? currentRequestId() ?? resolveRequestId(undefined);
  const { principal, error } = await resolvePrincipal(options.req?.get('authorization') ?? null);
  return {
    requestId,
    staff: principal,
    authError: error,
    http: options.req && options.res ? httpAccess(options.req, options.res) : noHttp,
    loaders: createLoaders(),
  };
}

/** The caller's details for a service call (per-IP limits). */
export const requestMeta = (ctx: Pick<GraphQLContext, 'http'>): RequestMeta => ({
  ip: ctx.http.ip,
});
