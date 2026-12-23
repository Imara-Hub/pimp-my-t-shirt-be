import { describe, expect, it } from 'vitest';
import { EnvError, parseEnv } from '../src/config/env.js';

const valid = {
  MONGODB_URI: 'mongodb://localhost:27017/pimp_dev?directConnection=true',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
};

describe('env validation', () => {
  it('applies defaults for optional variables', () => {
    const env = parseEnv(valid);
    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 4000,
      MONGODB_URI: valid.MONGODB_URI,
      LOG_LEVEL: 'info',
      JWT_ACCESS_SECRET: valid.JWT_ACCESS_SECRET,
      ACCESS_TOKEN_TTL_SECONDS: 900,
      REFRESH_TOKEN_TTL_DAYS: 7,
      SESSION_MAX_AGE_DAYS: 30,
      BCRYPT_COST: 12,
      COOKIE_SAMESITE: 'none',
      COOKIE_SECURE: true,
    });
  });

  it('coerces PORT from a string', () => {
    expect(parseEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it.each([
    ['missing MONGODB_URI', { JWT_ACCESS_SECRET: valid.JWT_ACCESS_SECRET }],
    ['missing JWT_ACCESS_SECRET', { MONGODB_URI: valid.MONGODB_URI }],
    ['JWT_ACCESS_SECRET shorter than 32 characters', { ...valid, JWT_ACCESS_SECRET: 'short' }],
    [
      'COOKIE_SAMESITE=none without COOKIE_SECURE',
      { ...valid, COOKIE_SAMESITE: 'none', COOKIE_SECURE: 'false' },
    ],
    [
      'refresh token longer than the session',
      { ...valid, REFRESH_TOKEN_TTL_DAYS: '40', SESSION_MAX_AGE_DAYS: '30' },
    ],
    ['a low BCRYPT_COST in production', { ...valid, NODE_ENV: 'production', BCRYPT_COST: '4' }],
    ['MONGODB_URI with wrong scheme', { MONGODB_URI: 'postgres://x' }],
    ['non-numeric PORT', { ...valid, PORT: 'abc' }],
    ['PORT out of range', { ...valid, PORT: '70000' }],
    ['unknown NODE_ENV', { ...valid, NODE_ENV: 'staging' }],
    ['unknown LOG_LEVEL', { ...valid, LOG_LEVEL: 'loud' }],
  ])('rejects %s', (_label, source) => {
    expect(() => parseEnv(source)).toThrow(EnvError);
  });

  it('never puts variable values in the error message', () => {
    const secret = 'mysql://admin:SuperSecret123@host';
    try {
      parseEnv({ MONGODB_URI: secret, JWT_ACCESS_SECRET: 'tiny-secret-value' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain('MONGODB_URI');
      expect((err as Error).message).not.toContain('SuperSecret123');
      expect((err as Error).message).not.toContain('tiny-secret-value');
    }
  });
});
