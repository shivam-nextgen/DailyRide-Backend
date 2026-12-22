import { jest } from '@jest/globals';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { checkDatabaseReadiness, evaluateHello } from '../../src/config/database.js';
import { createLogger } from '../../src/config/logger.js';
import type { ReadinessCheck } from '../../src/modules/health/health.routes.js';
import type { ErrorBody } from '../../src/utils/response.js';

function appWith(checks: readonly ReadinessCheck[], overrides: Record<string, string> = {}) {
  return createApp({
    env: parseEnv(overrides),
    logger: createLogger({ level: 'silent' }),
    readinessChecks: checks,
  });
}

describe('GET /health', () => {
  it('reports liveness without running dependency checks', async () => {
    const check = jest.fn<ReadinessCheck['check']>();
    const res = await request(appWith([{ name: 'mongodb', check }])).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'OK', data: { status: 'up' } });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('returns 200 with per-check status when every dependency is ready', async () => {
    const res = await request(
      appWith([
        { name: 'mongodb', check: () => Promise.resolve({ ready: true }) },
        { name: 'redis', check: () => Promise.resolve({ ready: true }) },
      ]),
    ).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      message: 'OK',
      data: { status: 'ready', checks: { mongodb: 'up', redis: 'up' } },
    });
  });

  it('returns 503 and names the failing dependency with a safe reason', async () => {
    const res = await request(
      appWith([
        {
          name: 'mongodb',
          check: () => Promise.resolve({ ready: false, reason: 'MongoDB is unreachable' }),
        },
        { name: 'redis', check: () => Promise.resolve({ ready: true }) },
      ]),
    ).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      success: false,
      message: 'Service is not ready',
      code: 'SERVICE_UNAVAILABLE',
      errors: [{ check: 'mongodb', reason: 'MongoDB is unreachable' }],
    });
  });

  it('treats a check that throws as not ready without leaking the error', async () => {
    const res = await request(
      appWith([
        {
          name: 'mongodb',
          check: () => Promise.reject(new Error('mongodb://admin:hunter2@db.internal refused')),
        },
      ]),
    ).get('/health/ready');
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
    expect((res.body as ErrorBody).errors).toEqual([{ check: 'mongodb', reason: 'Check failed' }]);
  });

  it('is exempt from rate limiting so probes are never throttled', async () => {
    const app = appWith([{ name: 'mongodb', check: () => Promise.resolve({ ready: true }) }], {
      RATE_LIMIT_MAX: '1',
    });
    for (let i = 0; i < 5; i += 1) {
      expect((await request(app).get('/health/ready')).status).toBe(200);
    }
  });
});

describe('evaluateHello', () => {
  it('is ready for a replica-set primary', () => {
    expect(evaluateHello({ setName: 'rs0', isWritablePrimary: true })).toEqual({ ready: true });
  });

  it('rejects a standalone server because transactions need a replica set', () => {
    expect(evaluateHello({ isWritablePrimary: true })).toEqual({
      ready: false,
      reason: 'MongoDB is not running as a replica set',
    });
  });

  it('rejects a replica-set member that is not the primary', () => {
    expect(evaluateHello({ setName: 'rs0', isWritablePrimary: false })).toEqual({
      ready: false,
      reason: 'MongoDB has no writable primary',
    });
  });
});

describe('checkDatabaseReadiness', () => {
  it('reports not ready, without hanging, when no connection was opened', async () => {
    expect(await checkDatabaseReadiness()).toEqual({
      ready: false,
      reason: 'MongoDB is not connected',
    });
  });
});
