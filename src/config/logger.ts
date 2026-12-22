import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { getEnv } from './env.js';
import { getRequestId } from '../middlewares/request-context.js';

/** Keys whose values must never appear in logs. Matched at depth 0, 1 and 2. */
const SENSITIVE_KEYS = [
  'password',
  'current_password',
  'new_password',
  'passwordHash',
  'otp',
  'otpHash',
  'token',
  'accessToken',
  'refreshToken',
  'fcmToken',
  'access_token',
  'refresh_token',
  'fcm_token',
  'email',
  'document_number',
  'documentNumber',
  'documentNumberEncrypted',
  'dob',
  'authorization',
  'cookie',
  'secret',
  'apiKey',
  'signature',
  'razorpay_signature',
  'bankAccountNo',
  'bankAccountNoEncrypted',
  'upiId',
  'upiIdEncrypted',
  'documentNumber',
  'aadhaar',
  'pan',
] as const;

/** Keys that are masked to their last four characters instead of fully removed. */
const MASKED_KEYS = ['mobile', 'phone'] as const;

const PREFIXES = ['', '*.', '*.*.'] as const;

export const REDACT_PATHS: readonly string[] = [
  ...[...SENSITIVE_KEYS, ...MASKED_KEYS].flatMap((key) =>
    PREFIXES.map((prefix) => `${prefix}${key}`),
  ),
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
];

const MASKED_KEY_SET: ReadonlySet<string> = new Set(MASKED_KEYS);

function censor(value: unknown, path: string[]): string {
  const key = path[path.length - 1];
  if (key !== undefined && MASKED_KEY_SET.has(key) && typeof value === 'string') {
    return value.length <= 4 ? '****' : `${'*'.repeat(value.length - 4)}${value.slice(-4)}`;
  }
  return '[REDACTED]';
}

export interface CreateLoggerOptions {
  level?: string;
  /** Output stream. Defaults to stdout. Tests pass an in-memory stream. */
  destination?: DestinationStream;
}

/** Builds a structured JSON logger that redacts sensitive fields and tags lines with the request ID. */
export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const loggerOptions: LoggerOptions = {
    level: options.level ?? 'info',
    redact: { paths: [...REDACT_PATHS], censor },
    mixin() {
      const requestId = getRequestId();
      return requestId === undefined ? {} : { requestId };
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return options.destination ? pino(loggerOptions, options.destination) : pino(loggerOptions);
}

let rootLogger: Logger | undefined;

/** Process-wide logger configured from the validated environment. */
export function getLogger(): Logger {
  rootLogger ??= createLogger({ level: getEnv().LOG_LEVEL });
  return rootLogger;
}

/** Test helper: drops the cached root logger. */
export function resetLoggerCache(): void {
  rootLogger = undefined;
}
