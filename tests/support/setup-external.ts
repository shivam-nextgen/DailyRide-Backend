import { randomBytes } from 'node:crypto';
import { loadDotEnv } from '../../src/config/load-env.js';

/**
 * Runs before every integration and e2e test file (Jest `setupFiles`).
 * Unit tests do not use it: they must not depend on a developer's local .env.
 */
process.env['NODE_ENV'] = 'test';
loadDotEnv();

// Safety net: whatever .env says, tests never touch the real application database.
// Each test file gets its own throwaway database name.
process.env['MONGODB_DB_NAME'] = `dailyride_test_${randomBytes(4).toString('hex')}`;

// A warm connection pool opens extra connections in the background. When a short test file ends
// while one is still authenticating, the driver loads a module after Jest has torn down the
// environment and the run exits with code 1. Tests open connections on demand instead.
process.env['MONGODB_MIN_POOL_SIZE'] = '0';
