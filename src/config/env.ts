import { z } from 'zod';

/** An optional string where an empty value means "not set". */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v ? v : undefined));

const S3_REQUIRED = [
  'S3_ENDPOINT',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'S3_PUBLIC_BUCKET',
  'S3_PRIVATE_BUCKET',
  'S3_PUBLIC_BASE_URL',
] as const;

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    MONGODB_URI: z
      .string()
      .min(1)
      .refine((v) => v.startsWith('mongodb://') || v.startsWith('mongodb+srv://'), {
        message: 'must start with mongodb:// or mongodb+srv://',
      }),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    // Admin auth (Feature 2)
    JWT_ACCESS_SECRET: z.string().min(32, { message: 'must be at least 32 characters' }),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    SESSION_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(12),
    COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('none'),
    COOKIE_SECURE: z.stringbool().default(true),
    COOKIE_DOMAIN: optionalString,

    // Security and deployment (Feature 18)
    /**
     * Browser origins allowed to call /graphql (the storefront and the dashboard), comma-separated,
     * e.g. https://pimpmytshirt.co.tz,https://admin.pimpmytshirt.co.tz. HTTPS only in production.
     */
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      )
      .pipe(
        z.array(
          z.url().refine((o) => URL.parse(o)?.origin === o, {
            message: 'each origin is scheme://host[:port] with nothing after it',
          }),
        ),
      ),
    /**
     * How many proxies sit in front of the server (load balancer, CDN), so req.ip is the buyer's
     * address for the rate limits. 0 = none (the default; never trust a header you did not set).
     */
    TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),

    // File storage (Feature 4)
    STORAGE_DRIVER: z.enum(['s3', 'local']).default('s3'),
    S3_ENDPOINT: optionalString.pipe(z.url().optional()),
    S3_REGION: z.string().min(1).default('auto'),
    S3_ACCESS_KEY_ID: optionalString,
    S3_SECRET_ACCESS_KEY: optionalString,
    S3_PUBLIC_BUCKET: optionalString,
    S3_PRIVATE_BUCKET: optionalString,
    S3_PUBLIC_BASE_URL: optionalString.pipe(z.url().optional()),
    S3_FORCE_PATH_STYLE: z.stringbool().default(false),
    LOCAL_STORAGE_DIR: z.string().min(1).default('.storage'),
    /** How clients reach this API, for local storage links. Defaults to http://localhost:PORT. */
    LOCAL_STORAGE_BASE_URL: optionalString.pipe(z.url().optional()),

    // Phone confirmation and SMS (Feature 7)
    /** Key for hashing SMS confirmation codes (HMAC); codes are never stored in clear text. */
    OTP_SECRET: z.string().min(32, { message: 'must be at least 32 characters' }),
    /**
     * console: prints SMS in the server console (development and tests only).
     * none: no SMS gateway yet. Pay on delivery and at pickup need the SMS code, so they are not offered.
     */
    SMS_DRIVER: z.enum(['console', 'none']).default('console'),

    /**
     * Online payments (Feature 11). mock: the test gateway (development and tests only).
     * none: no gateway yet, so online payment is not offered. With SMS also none, orders are closed.
     */
    PAYMENT_DRIVER: z.enum(['mock', 'none']).default('mock'),

    // One-time owner sign-up: when set, signUpOwner needs it. In production the sign-up is closed
    // without it (yarn seed:owner still works).
    SETUP_TOKEN: optionalString.pipe(
      z.string().min(32, { message: 'must be at least 32 characters' }).optional(),
    ),

    /**
     * Email (Feature 13). console: development and tests only. resend: Resend, with the values below.
     * none: no provider yet (allowed in production): queued emails wait until one is set.
     */
    EMAIL_DRIVER: z.enum(['console', 'resend', 'none']).default('console'),
    /** Resend API key (re_...). Required with EMAIL_DRIVER=resend. */
    RESEND_API_KEY: optionalString.pipe(z.string().startsWith('re_').optional()),
    /** Sender, on a domain verified in Resend, e.g. `Pimp My T-shirt <orders@pimpmytshirt.com>`. */
    EMAIL_FROM: optionalString.pipe(
      z
        .string()
        .max(200)
        .regex(/^(?:[^<>]+<[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>|[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+)$/, {
          message: 'must be an address, or `Name <address>`',
        })
        .optional(),
    ),
    /** Optional address replies go to. */
    EMAIL_REPLY_TO: optionalString.pipe(z.email().optional()),
    // The shop's POS (pimp-be): products, prices and stock come from it. POS_API_URL is its address
    // (e.g. https://pos-api.example.com, no /graphql); POS_API_KEY is its ONLINE_SHOP_API_KEY.
    // Without POS_API_URL the catalogue is managed here by hand (development and tests only).
    POS_API_URL: optionalString.pipe(z.url().optional()),
    POS_API_KEY: optionalString.pipe(
      z.string().min(32, { message: 'must be at least 32 characters' }).optional(),
    ),

    /** Signs mock gateway webhooks. Development and tests only. */
    MOCK_PAYMENT_WEBHOOK_SECRET: z
      .string()
      .min(32, { message: 'must be at least 32 characters' })
      .optional(),
  })
  .refine((env) => env.COOKIE_SAMESITE !== 'none' || env.COOKIE_SECURE, {
    message: 'must be true when COOKIE_SAMESITE=none (browsers reject the cookie otherwise)',
    path: ['COOKIE_SECURE'],
  })
  .refine((env) => env.REFRESH_TOKEN_TTL_DAYS <= env.SESSION_MAX_AGE_DAYS, {
    message: 'must not be longer than SESSION_MAX_AGE_DAYS',
    path: ['REFRESH_TOKEN_TTL_DAYS'],
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.BCRYPT_COST >= 10, {
    message: 'must be at least 10 in production',
    path: ['BCRYPT_COST'],
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.SMS_DRIVER !== 'console', {
    message: 'console SMS is for development only; set a real SMS gateway, or none, in production',
    path: ['SMS_DRIVER'],
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.EMAIL_DRIVER !== 'console', {
    message: 'console email is for development only; set Resend, or none, in production',
    path: ['EMAIL_DRIVER'],
  })
  .refine((env) => env.NODE_ENV !== 'production' || env.PAYMENT_DRIVER !== 'mock', {
    message:
      'the mock payment gateway is for development only; set the real gateway, or none, in production',
    path: ['PAYMENT_DRIVER'],
  })
  .refine((env) => env.EMAIL_DRIVER !== 'resend' || env.RESEND_API_KEY !== undefined, {
    message: 'is required when EMAIL_DRIVER=resend',
    path: ['RESEND_API_KEY'],
  })
  .refine((env) => env.EMAIL_DRIVER !== 'resend' || env.EMAIL_FROM !== undefined, {
    message: 'is required when EMAIL_DRIVER=resend',
    path: ['EMAIL_FROM'],
  })
  .refine((env) => env.PAYMENT_DRIVER !== 'mock' || env.MOCK_PAYMENT_WEBHOOK_SECRET !== undefined, {
    message: 'is required when PAYMENT_DRIVER=mock',
    path: ['MOCK_PAYMENT_WEBHOOK_SECRET'],
  })
  .refine(
    (env) =>
      env.NODE_ENV !== 'production' ||
      (env.CORS_ORIGINS.length > 0 && env.CORS_ORIGINS.every((o) => o.startsWith('https://'))),
    {
      message: 'must list the https origins of the storefront and dashboard in production',
      path: ['CORS_ORIGINS'],
    },
  )
  .refine((env) => !env.POS_API_URL || env.POS_API_KEY !== undefined, {
    message: 'is required when POS_API_URL is set',
    path: ['POS_API_KEY'],
  })
  .refine(
    (env) => env.NODE_ENV !== 'production' || env.POS_API_URL?.startsWith('https://') === true,
    {
      message:
        'must be the https address of the POS in production (products and stock come from it)',
      path: ['POS_API_URL'],
    },
  )
  .refine((env) => env.NODE_ENV !== 'production' || env.STORAGE_DRIVER === 's3', {
    message: 'must be s3 in production (local storage is for tests only)',
    path: ['STORAGE_DRIVER'],
  })
  .superRefine((env, ctx) => {
    if (env.STORAGE_DRIVER !== 's3') return;
    for (const name of S3_REQUIRED) {
      if (!env[name])
        ctx.addIssue({
          code: 'custom',
          message: 'is required when STORAGE_DRIVER=s3',
          path: [name],
        });
    }
    if (env.S3_PUBLIC_BUCKET && env.S3_PUBLIC_BUCKET === env.S3_PRIVATE_BUCKET) {
      ctx.addIssue({
        code: 'custom',
        message: 'must differ from S3_PUBLIC_BUCKET',
        path: ['S3_PRIVATE_BUCKET'],
      });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

export class EnvError extends Error {
  override name = 'EnvError';
}

/** Validates env vars. The error message lists variable names and problems only, never values (they may be secrets). */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new EnvError(`Invalid environment variables:\n${problems.join('\n')}`);
  }
  return result.data;
}

let cached: Env | undefined;

export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Tests only: read process.env again on the next getEnv(). */
export function resetEnvCache(): void {
  cached = undefined;
}
