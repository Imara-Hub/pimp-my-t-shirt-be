import type { CookieOptions } from 'express';
import type { Env } from '../../config/env.js';

export const REFRESH_COOKIE = 'pmt_rt';

/** Refresh cookie: httpOnly, only sent to /graphql, SameSite/Secure/Domain from env. */
export function refreshCookieOptions(
  env: Pick<Env, 'COOKIE_SAMESITE' | 'COOKIE_SECURE' | 'COOKIE_DOMAIN'>,
  expires?: Date,
): CookieOptions {
  return {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAMESITE,
    path: '/graphql',
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
    ...(expires ? { expires } : {}),
  };
}
