import { z } from 'zod';

const DEV_JWT_ACCESS_SECRET = 'dev-only-access-secret-do-not-use-in-production-0001';
const DEV_JWT_REFRESH_SECRET = 'dev-only-refresh-secret-do-not-use-in-production-0002';
const DEV_ADMIN_JWT_SECRET = 'dev-only-admin-secret-do-not-use-in-production-0003';
const DEV_OTP_HASH_SECRET = 'dev-only-otp-hash-secret-do-not-use-in-production-0004';

const MIN_SECRET_LENGTH = 32;
const PLACEHOLDER_PATTERN = /change[_-]?me|^\.\.\.$|example|placeholder/i;

const emptyToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/** Treats an empty string (for example `KEY=` in a .env file) as "not set". */
const optionalString = z.preprocess(emptyToUndefined, z.string().min(1).optional());

const booleanString = z.enum(['true', 'false']).transform((value) => value === 'true');

const duration = z.string().regex(/^\d+[smhd]$/, 'Must look like 15m, 30d, 3600s or 12h');

const intFromString = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const isOrigin = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  } catch {
    return false;
  }
};

const originList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin !== ''),
  )
  .pipe(
    z.array(
      z
        .string()
        .refine(isOrigin, 'Must be an origin like https://app.example.com (no path, no wildcard)'),
    ),
  );
const rawEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.preprocess(emptyToUndefined, intFromString(0, 65535).default(3000)),
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  ),
  API_PREFIX: z
    .string()
    .regex(/^[a-z0-9][a-z0-9/_-]*$/i, 'Must not start or end with a slash')
    .default('api/v1'),

  CORS_ALLOWED_ORIGINS: originList,
  TRUST_PROXY: z.preprocess(emptyToUndefined, intFromString(0, 10).optional()),
  BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'Must look like 100kb or 1mb')
    .default('100kb'),
  RATE_LIMIT_WINDOW_MS: intFromString(1000, 3_600_000).default(60_000),
  RATE_LIMIT_MAX: intFromString(1, 100_000).default(300),
  MONGODB_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\/.+/, 'Must start with mongodb:// or mongodb+srv://')
    .default('mongodb://localhost:27018/dailyride?replicaSet=rs0'),
  MONGODB_DB_NAME: z.string().min(1).default('dailyride'),
  MONGODB_MAX_POOL_SIZE: intFromString(1, 1000).default(50),
  MONGODB_MIN_POOL_SIZE: intFromString(0, 1000).default(5),
  MONGODB_SERVER_SELECTION_TIMEOUT_MS: intFromString(100, 120_000).default(5000),

  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\/.+/, 'Must start with redis:// or rediss://')
    .default('redis://localhost:6379'),

  JWT_ACCESS_SECRET: optionalString,
  JWT_ACCESS_TTL: duration.default('15m'),
  JWT_REFRESH_SECRET: optionalString,
  JWT_REFRESH_TTL: duration.default('30d'),
  ADMIN_JWT_SECRET: optionalString,

  OTP_TTL_MIN: intFromString(1, 60).default(5),
  OTP_MAX_ATTEMPTS: intFromString(1, 10).default(3),
  OTP_RESEND_SECONDS: intFromString(0, 3600).default(30),
  /** Key for hashing OTPs (HMAC). Without it a leaked database could be brute-forced, as a 6-digit code has only a million values. */
  OTP_HASH_SECRET: optionalString,
  /** Codes one mobile number may be sent per hour. */
  OTP_SEND_LIMIT_PER_HOUR: intFromString(1, 100).default(5),
  /** Requests per minute per IP address for the login endpoints (send and verify OTP). */
  AUTH_IP_LIMIT_PER_MINUTE: intFromString(1, 1000).default(10),
  REFRESH_IP_LIMIT_PER_MINUTE: intFromString(1, 10000).default(60),

  SMS_PROVIDER: z.enum(['msg91', 'twilio', 'fake']).default('fake'),
  // Development only: the fake SMS provider prints each OTP to the terminal so you can log in. Default off.
  SMS_FAKE_PRINT: z.preprocess(emptyToUndefined, booleanString.default(false)),
  SMS_API_KEY: optionalString,
  SMS_SENDER_ID: optionalString,
  SMS_DLT_TEMPLATE_OTP: optionalString,

  GOOGLE_MAPS_SERVER_KEY: optionalString,

  RAZORPAY_KEY_ID: optionalString,
  RAZORPAY_KEY_SECRET: optionalString,
  RAZORPAY_WEBHOOK_SECRET: optionalString,
  RAZORPAYX_ACCOUNT_NUMBER: optionalString,

  FCM_SERVICE_ACCOUNT_JSON: optionalString,

  AWS_REGION: z.string().min(1).default('ap-south-1'),
  S3_BUCKET: optionalString,
  S3_SIGNED_URL_TTL: intFromString(30, 3600).default(300),

  SWAGGER_ENABLED: z.preprocess(emptyToUndefined, booleanString.optional()),
  SENTRY_DSN: optionalString,
});

/** Variables that must be set (and must not be placeholders) when NODE_ENV=production. */
const PRODUCTION_REQUIRED_SECRETS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'ADMIN_JWT_SECRET',
  'OTP_HASH_SECRET',
  'GOOGLE_MAPS_SERVER_KEY',
  'RAZORPAY_KEY_ID',
  'RAZORPAY_KEY_SECRET',
  'RAZORPAY_WEBHOOK_SECRET',
  'FCM_SERVICE_ACCOUNT_JSON',
  'S3_BUCKET',
] as const;

const JWT_SECRET_KEYS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'ADMIN_JWT_SECRET',
  'OTP_HASH_SECRET',
] as const;

const envSchema = rawEnvSchema
  .superRefine((env, ctx) => {
    if (env.MONGODB_MIN_POOL_SIZE > env.MONGODB_MAX_POOL_SIZE) {
      ctx.addIssue({
        code: 'custom',
        path: ['MONGODB_MIN_POOL_SIZE'],
        message: 'Must not exceed MONGODB_MAX_POOL_SIZE',
      });
    }

    if (env.NODE_ENV !== 'production') return;

    if (env.TRUST_PROXY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['TRUST_PROXY'],
        message: 'Must be set explicitly in production (number of proxy hops, 0 if none)',
      });
    }
    for (const key of PRODUCTION_REQUIRED_SECRETS) {
      const value = env[key];
      if (value === undefined) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Required in production' });
      } else if (PLACEHOLDER_PATTERN.test(value)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Must not be a placeholder value' });
      }
    }

    for (const key of JWT_SECRET_KEYS) {
      const value = env[key];
      if (value !== undefined && value.length < MIN_SECRET_LENGTH) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Must be at least ${String(MIN_SECRET_LENGTH)} characters in production`,
        });
      }
    }

    const secrets = JWT_SECRET_KEYS.map((key) => env[key]).filter((v) => v !== undefined);
    if (new Set(secrets).size !== secrets.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ACCESS_SECRET'],
        message:
          'JWT_ACCESS_SECRET, JWT_REFRESH_SECRET, ADMIN_JWT_SECRET and OTP_HASH_SECRET must all differ',
      });
    }

    if (env.SMS_PROVIDER === 'fake') {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: 'The fake SMS provider is not allowed in production',
      });
    }
  })
  .transform((env) => {
    const production = env.NODE_ENV === 'production';
    return {
      ...env,
      JWT_ACCESS_SECRET: env.JWT_ACCESS_SECRET ?? DEV_JWT_ACCESS_SECRET,
      JWT_REFRESH_SECRET: env.JWT_REFRESH_SECRET ?? DEV_JWT_REFRESH_SECRET,
      ADMIN_JWT_SECRET: env.ADMIN_JWT_SECRET ?? DEV_ADMIN_JWT_SECRET,
      OTP_HASH_SECRET: env.OTP_HASH_SECRET ?? DEV_OTP_HASH_SECRET,
      TRUST_PROXY: env.TRUST_PROXY ?? 0,
      // Quiet during tests unless a level is set explicitly.
      LOG_LEVEL: env.LOG_LEVEL ?? (env.NODE_ENV === 'test' ? 'silent' : 'info'),
      // Swagger is off in production unless explicitly enabled.
      SWAGGER_ENABLED: env.SWAGGER_ENABLED ?? !production,
    };
  });

export type Env = z.output<typeof envSchema>;

/** Thrown when the environment is invalid. Messages never contain variable values. */
export class EnvValidationError extends Error {
  readonly issues: readonly { path: string; message: string }[];

  constructor(issues: readonly { path: string; message: string }[]) {
    super(
      `Invalid environment configuration:\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`,
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

/** Validates a raw environment object (for example process.env). Pure and side-effect free. */
export function parseEnv(source: NodeJS.ProcessEnv | Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(root)',
        message: issue.message,
      })),
    );
  }
  return result.data;
}

let cached: Env | undefined;

/** Returns the validated process environment, parsing it once. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Test helper: clears the cached environment. */
export function resetEnvCache(): void {
  cached = undefined;
}
