import { jest } from '@jest/globals';
import type { Logger } from 'pino';
import {
  MapsProviderError,
  RedisCircuitBreaker,
  RedisMapsQuotaObserver,
  type MapsRedisClient,
} from '../../../src/services/maps/index.js';
import { fixedClock } from '../../../src/utils/date.js';

function createFakeRedis(now: () => number) {
  const store = new Map<string, { value: string; expiresAtMs?: number }>();

  const read = (key: string) => {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs !== undefined && now() >= entry.expiresAtMs) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  const client: MapsRedisClient = {
    get(key) {
      return Promise.resolve(read(key)?.value ?? null);
    },
    set(key: string, value: string, _px: 'PX', ttlMs: number, nx?: 'NX'): Promise<string | null> {
      if (nx === 'NX' && read(key) !== undefined) return Promise.resolve(null);
      store.set(key, { value, expiresAtMs: now() + ttlMs });
      return Promise.resolve('OK');
    },
    incr(key) {
      const entry = read(key);
      const next = (entry ? Number(entry.value) : 0) + 1;
      store.set(key, {
        value: String(next),
        ...(entry?.expiresAtMs === undefined ? {} : { expiresAtMs: entry.expiresAtMs }),
      });
      return Promise.resolve(next);
    },
    expire(key, seconds) {
      const entry = read(key);
      if (!entry) return Promise.resolve(0);
      entry.expiresAtMs = now() + seconds * 1000;
      return Promise.resolve(1);
    },
    del(...keys) {
      let deleted = 0;
      for (const key of keys) {
        if (store.delete(key)) deleted += 1;
      }
      return Promise.resolve(deleted);
    },
  };

  return { client, store };
}

function mockLogger(): Logger {
  return {
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    fatal: jest.fn(),
    trace: jest.fn(),
    silent: jest.fn(),
    level: 'silent',
  } as unknown as Logger;
}

describe('RedisCircuitBreaker', () => {
  it('shares open state across instances and permits only one half-open probe', async () => {
    let time = 1_000;
    const redis = createFakeRedis(() => time);
    const logger = mockLogger();
    const a = new RedisCircuitBreaker(() => redis.client, {
      config: { failureThreshold: 2, resetTimeoutMs: 10_000 },
      probeLeaseMs: 5_000,
      now: () => time,
      logger,
    });
    const b = new RedisCircuitBreaker(() => redis.client, {
      config: { failureThreshold: 2, resetTimeoutMs: 10_000 },
      probeLeaseMs: 5_000,
      now: () => time,
      logger,
    });

    expect(await a.allowRequest()).toBe(true);
    await a.onFailure();
    await b.onFailure(); // second failure from another instance trips the shared circuit

    expect(await a.allowRequest()).toBe(false);
    expect(await b.allowRequest()).toBe(false);

    // After cooldown, exactly one instance wins the half-open probe lock.
    time += 10_000;
    const [aAllowed, bAllowed] = await Promise.all([a.allowRequest(), b.allowRequest()]);
    expect([aAllowed, bAllowed].filter(Boolean)).toHaveLength(1);

    const winner = aAllowed ? a : b;
    await winner.onSuccess();
    expect(await a.allowRequest()).toBe(true);
    expect(await b.allowRequest()).toBe(true);
  });

  it('re-opens on probe failure or releaseProbe', async () => {
    let time = 1_000;
    const redis = createFakeRedis(() => time);
    const breaker = new RedisCircuitBreaker(() => redis.client, {
      config: { failureThreshold: 1, resetTimeoutMs: 5_000 },
      now: () => time,
      logger: mockLogger(),
    });

    await breaker.onFailure();
    expect(await breaker.allowRequest()).toBe(false);

    time += 5_000;
    expect(await breaker.allowRequest()).toBe(true);
    await breaker.releaseProbe();
    expect(await breaker.allowRequest()).toBe(false);

    time += 5_000;
    expect(await breaker.allowRequest()).toBe(true);
    await breaker.onFailure();
    expect(await breaker.allowRequest()).toBe(false);
  });

  it('falls back to local breaker when Redis is unreachable', async () => {
    const logger = mockLogger();
    const down = (): MapsRedisClient => {
      throw new Error('redis down');
    };
    const breaker = new RedisCircuitBreaker(down, {
      config: { failureThreshold: 1, resetTimeoutMs: 10_000 },
      logger,
    });

    expect(await breaker.allowRequest()).toBe(true);
    await breaker.onFailure();
    expect(await breaker.allowRequest()).toBe(false);
  });
});

describe('RedisMapsQuotaObserver', () => {
  it('counts daily usage, warns at threshold, and enforces hard daily caps', async () => {
    const redis = createFakeRedis(() => Date.parse('2026-12-22T06:00:00Z'));
    const logger = mockLogger();
    const quota = new RedisMapsQuotaObserver(() => redis.client, {
      dailyLimits: { autocomplete: 2, total: 5 },
      warnRatio: 0.5,
      clock: fixedClock('2026-12-22T06:00:00Z'),
      logger,
    });

    await quota.beforeCall('autocomplete'); // warn at 1 of 2
    expect(logger.warn).toHaveBeenCalledTimes(1);
    await quota.beforeCall('autocomplete'); // 2 of 2 (allowed)
    await expect(quota.beforeCall('autocomplete')).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      retryable: false,
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(await redis.client.get('dailyride:maps:quota:2026-12-22:total')).toBe('3');
    expect(await redis.client.get('dailyride:maps:quota:2026-12-22:autocomplete')).toBe('3');
  });

  it('fails open by default when Redis is down and respects failClosed', async () => {
    const down = (): MapsRedisClient => {
      throw new Error('redis down');
    };
    const openQuota = new RedisMapsQuotaObserver(down, { logger: mockLogger() });
    await expect(openQuota.beforeCall('compute_route')).resolves.toBeUndefined();

    const closedQuota = new RedisMapsQuotaObserver(down, {
      failClosed: true,
      logger: mockLogger(),
    });
    await expect(closedQuota.beforeCall('compute_route')).rejects.toBeInstanceOf(MapsProviderError);
  });
});
