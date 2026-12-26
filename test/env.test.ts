import { describe, expect, it } from 'vitest';
import { EnvError, parseEnv } from '../src/config/env.js';

const s3 = {
  S3_ENDPOINT: 'http://localhost:8333',
  S3_ACCESS_KEY_ID: 'key-id',
  S3_SECRET_ACCESS_KEY: 'key-secret',
  S3_PUBLIC_BUCKET: 'pmt-public',
  S3_PRIVATE_BUCKET: 'pmt-private',
  S3_PUBLIC_BASE_URL: 'http://localhost:8333/pmt-public',
};

const valid = {
  MONGODB_URI: 'mongodb://localhost:27017/pimp_dev?directConnection=true',
  JWT_ACCESS_SECRET: 'x'.repeat(32),
  OTP_SECRET: 'o'.repeat(32),
  MOCK_PAYMENT_WEBHOOK_SECRET: 'm'.repeat(32),
  ...s3,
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
      CORS_ORIGINS: ['http://localhost:3000'],
      TRUST_PROXY: 0,
      STORAGE_DRIVER: 's3',
      ...s3,
      S3_REGION: 'auto',
      S3_FORCE_PATH_STYLE: false,
      LOCAL_STORAGE_DIR: '.storage',
      OTP_SECRET: valid.OTP_SECRET,
      SMS_DRIVER: 'console',
      PAYMENT_DRIVER: 'mock',
      EMAIL_DRIVER: 'console',
      MOCK_PAYMENT_WEBHOOK_SECRET: valid.MOCK_PAYMENT_WEBHOOK_SECRET,
    });
  });

  it('local storage needs no S3 settings outside production', () => {
    const { MONGODB_URI, JWT_ACCESS_SECRET, OTP_SECRET, MOCK_PAYMENT_WEBHOOK_SECRET } = valid;
    expect(
      parseEnv({
        MONGODB_URI,
        JWT_ACCESS_SECRET,
        OTP_SECRET,
        MOCK_PAYMENT_WEBHOOK_SECRET,
        STORAGE_DRIVER: 'local',
      }).STORAGE_DRIVER,
    ).toBe('local');
  });

  it('an empty SETUP_TOKEN means not set (as copied from .env.example)', () => {
    expect(parseEnv({ ...valid, SETUP_TOKEN: '' }).SETUP_TOKEN).toBeUndefined();
  });

  it('CORS_ORIGINS is a comma-separated list of bare origins; TRUST_PROXY a number', () => {
    const env = parseEnv({
      ...valid,
      CORS_ORIGINS: ' https://shop.example.co.tz , https://admin.example.co.tz ',
      TRUST_PROXY: '1',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://shop.example.co.tz', 'https://admin.example.co.tz']);
    expect(env.TRUST_PROXY).toBe(1);
    expect(parseEnv(valid)).toMatchObject({
      CORS_ORIGINS: ['http://localhost:3000'],
      TRUST_PROXY: 0,
    });
    expect(() => parseEnv({ ...valid, CORS_ORIGINS: 'https://shop.example.co.tz/path' })).toThrow(
      EnvError,
    );
    expect(() => parseEnv({ ...valid, CORS_ORIGINS: 'shop.example.co.tz' })).toThrow(EnvError);
    expect(() => parseEnv({ ...valid, TRUST_PROXY: 'true' })).toThrow(EnvError);
  });

  it('production needs https CORS origins', () => {
    const message = (source: Record<string, string | undefined>) => {
      try {
        parseEnv(source);
        return '';
      } catch (err) {
        return (err as Error).message;
      }
    };
    const production = { ...valid, NODE_ENV: 'production' };
    expect(message(production)).toContain('CORS_ORIGINS');
    expect(message({ ...production, CORS_ORIGINS: 'https://shop.example.co.tz' })).not.toContain(
      'CORS_ORIGINS',
    );
  });

  it('production accepts SMS and payments off and Resend email, never the test drivers', () => {
    const production = {
      ...valid,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://pimpmytshirt.com',
      POS_API_URL: 'https://pos-api.example.com',
      POS_API_KEY: 'p'.repeat(32),
      MOCK_PAYMENT_WEBHOOK_SECRET: undefined,
      SMS_DRIVER: 'none',
      PAYMENT_DRIVER: 'none',
      EMAIL_DRIVER: 'resend',
      RESEND_API_KEY: 're_' + 'k'.repeat(30),
      EMAIL_FROM: 'Pimp My T-shirt <orders@pimpmytshirt.com>',
    };
    expect(parseEnv(production)).toMatchObject({
      SMS_DRIVER: 'none',
      PAYMENT_DRIVER: 'none',
      EMAIL_DRIVER: 'resend',
      EMAIL_FROM: 'Pimp My T-shirt <orders@pimpmytshirt.com>',
    });
    expect(parseEnv({ ...production, EMAIL_FROM: 'orders@pimpmytshirt.com' }).EMAIL_FROM).toBe(
      'orders@pimpmytshirt.com',
    );
    expect(() => parseEnv({ ...production, SMS_DRIVER: 'console' })).toThrow(EnvError);
    expect(() =>
      parseEnv({
        ...production,
        PAYMENT_DRIVER: 'mock',
        MOCK_PAYMENT_WEBHOOK_SECRET: 'm'.repeat(32),
      }),
    ).toThrow(EnvError);
    expect(() => parseEnv({ ...production, EMAIL_DRIVER: 'console' })).toThrow(EnvError);
    // No email provider yet: allowed, and needs no Resend values.
    expect(
      parseEnv({
        ...production,
        EMAIL_DRIVER: 'none',
        RESEND_API_KEY: undefined,
        EMAIL_FROM: undefined,
      }).EMAIL_DRIVER,
    ).toBe('none');
  });

  it.each([
    ['Resend without its key', { RESEND_API_KEY: undefined }],
    ['Resend without a sender', { EMAIL_FROM: undefined }],
    ['a Resend key of the wrong form', { RESEND_API_KEY: 'sk_123' }],
    ['a sender that is not an address', { EMAIL_FROM: 'Pimp My T-shirt' }],
    ['a reply-to that is not an address', { EMAIL_REPLY_TO: 'help' }],
  ])('rejects %s', (_label, extra) => {
    const resend = {
      ...valid,
      EMAIL_DRIVER: 'resend',
      RESEND_API_KEY: 're_' + 'k'.repeat(30),
      EMAIL_FROM: 'orders@pimpmytshirt.com',
    };
    expect(() => parseEnv({ ...resend, ...extra })).toThrow(EnvError);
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
    ['missing OTP_SECRET', { ...valid, OTP_SECRET: undefined }],
    ['OTP_SECRET shorter than 32 characters', { ...valid, OTP_SECRET: 'short' }],
    ['console SMS in production', { ...valid, NODE_ENV: 'production' }],
    ['console email in production', { ...valid, NODE_ENV: 'production' }],
    ['a short SETUP_TOKEN', { ...valid, SETUP_TOKEN: 'short' }],
    [
      'the mock payment gateway in production',
      { ...valid, NODE_ENV: 'production', SMS_DRIVER: 'console' },
    ],
    [
      'mock payments without a webhook secret',
      { ...valid, MOCK_PAYMENT_WEBHOOK_SECRET: undefined },
    ],
    ['a short mock webhook secret', { ...valid, MOCK_PAYMENT_WEBHOOK_SECRET: 'short' }],
    ['non-numeric PORT', { ...valid, PORT: 'abc' }],
    ['PORT out of range', { ...valid, PORT: '70000' }],
    ['unknown NODE_ENV', { ...valid, NODE_ENV: 'staging' }],
    ['unknown LOG_LEVEL', { ...valid, LOG_LEVEL: 'loud' }],
    ['local storage in production', { ...valid, NODE_ENV: 'production', STORAGE_DRIVER: 'local' }],
    ['s3 storage without S3_ENDPOINT', { ...valid, S3_ENDPOINT: '' }],
    ['s3 storage without the secret key', { ...valid, S3_SECRET_ACCESS_KEY: '' }],
    ['the same bucket for public and private', { ...valid, S3_PRIVATE_BUCKET: 'pmt-public' }],
    ['an S3_PUBLIC_BASE_URL that is not a URL', { ...valid, S3_PUBLIC_BASE_URL: 'cdn' }],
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
