import { describe, expect, it } from 'vitest';
import { EnvError, parseEnv } from '../src/config/env.js';

const valid = { MONGODB_URI: 'mongodb://localhost:27017/pimp_dev?directConnection=true' };

describe('env validation', () => {
  it('applies defaults for optional variables', () => {
    const env = parseEnv(valid);
    expect(env).toEqual({
      NODE_ENV: 'development',
      PORT: 4000,
      MONGODB_URI: valid.MONGODB_URI,
      LOG_LEVEL: 'info',
    });
  });

  it('coerces PORT from a string', () => {
    expect(parseEnv({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it.each([
    ['missing MONGODB_URI', {}],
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
      parseEnv({ MONGODB_URI: secret });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toContain('MONGODB_URI');
      expect((err as Error).message).not.toContain('SuperSecret123');
    }
  });
});
