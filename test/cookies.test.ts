import { describe, expect, it } from 'vitest';
import { refreshCookieOptions } from '../src/modules/auth/cookies.js';

describe('refresh cookie options', () => {
  it('production default: httpOnly, SameSite=None, Secure, only for /graphql', () => {
    const expires = new Date('2030-01-01T00:00:00Z');
    expect(
      refreshCookieOptions(
        { COOKIE_SAMESITE: 'none', COOKIE_SECURE: true, COOKIE_DOMAIN: undefined },
        expires,
      ),
    ).toEqual({ httpOnly: true, secure: true, sameSite: 'none', path: '/graphql', expires });
  });

  it('adds the domain when COOKIE_DOMAIN is set', () => {
    expect(
      refreshCookieOptions({
        COOKIE_SAMESITE: 'none',
        COOKIE_SECURE: true,
        COOKIE_DOMAIN: 'api.example.co.tz',
      }),
    ).toMatchObject({ domain: 'api.example.co.tz' });
  });
});
