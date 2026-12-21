import { randomBytes, randomInt } from 'node:crypto';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import type { AuthService } from '../../src/modules/auth/auth.service.js';
import type { SessionRevocations } from '../../src/modules/auth/session-revocations.js';
import type { MalwareScanner } from '../../src/services/malware-scan.js';
import type { ObjectStorage } from '../../src/services/storage/object-storage.js';
import type { RateLimiter } from '../../src/services/rate-limiter.js';
import type { SmsProvider } from '../../src/services/sms/sms-provider.js';
import type { ReadinessCheck } from '../../src/modules/health/health.routes.js';
import { buildTestEnv } from './database.js';

/** A fake Indian mobile number in E.164 form. Never a real subscriber range in practice. */
export function uniqueMobile(): string {
  return `+9190${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
}

export function uniqueEmail(prefix = 'user'): string {
  return `${prefix}-${randomBytes(4).toString('hex')}@example.test`;
}

/** A 24-character hex string shaped like a MongoDB ObjectId. */
export function fakeObjectId(): string {
  return randomBytes(12).toString('hex');
}

export interface TestAppOptions {
  /** Environment overrides, for example `{ RATE_LIMIT_MAX: '3' }`. */
  env?: Record<string, string>;
  readinessChecks?: readonly ReadinessCheck[];
  rateLimiter?: RateLimiter;
  smsProvider?: SmsProvider;
  authService?: AuthService;
  sessionRevocations?: SessionRevocations;
  objectStorage?: ObjectStorage;
  malwareScanner?: MalwareScanner;
}

/** Express app with test configuration and a silent logger. Does not listen on a port. */
export function createTestApp(options: TestAppOptions = {}): Express {
  return createApp({
    env: buildTestEnv(options.env),
    logger: createLogger({ level: 'silent' }),
    ...(options.readinessChecks ? { readinessChecks: options.readinessChecks } : {}),
    ...(options.rateLimiter ? { rateLimiter: options.rateLimiter } : {}),
    ...(options.smsProvider ? { smsProvider: options.smsProvider } : {}),
    ...(options.authService ? { authService: options.authService } : {}),
    ...(options.sessionRevocations ? { sessionRevocations: options.sessionRevocations } : {}),
    ...(options.objectStorage ? { objectStorage: options.objectStorage } : {}),
    ...(options.malwareScanner ? { malwareScanner: options.malwareScanner } : {}),
  });
}
