import { pino } from 'pino';
import { getEnv } from '../config/env.js';

/**
 * Paths that must never reach the logs (rule 12). Values are replaced, not removed, so we can still see
 * that a field was present. Add new sensitive field names here as features introduce them.
 */
export const REDACT_PATHS = [
  'password',
  'newPassword',
  'currentPassword',
  'token',
  'accessToken',
  'refreshToken',
  'otp',
  'smsCode',
  'phone',
  'secret',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.otp',
  '*.smsCode',
  '*.phone',
  '*.secret',
  'headers.authorization',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

function createLogger() {
  const env = getEnv();
  return pino({
    level: env.LOG_LEVEL,
    base: { service: 'pimp-my-t-shirt-be' },
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
    ...(env.NODE_ENV === 'development'
      ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } } }
      : {}),
  });
}

export const logger = createLogger();
export type Logger = typeof logger;
