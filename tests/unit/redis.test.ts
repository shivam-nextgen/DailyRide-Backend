import {
  checkRedisReadiness,
  disconnectRedis,
  getRedis,
  redisRetryDelay,
} from '../../src/config/redis.js';

describe('redisRetryDelay', () => {
  const noJitter = () => 0;
  const maxJitter = () => 1;

  it('backs off exponentially from 100 ms', () => {
    expect([1, 2, 3, 4].map((n) => redisRetryDelay(n, noJitter))).toEqual([100, 200, 400, 800]);
  });

  it('caps the delay at 5 seconds without jitter and 6 seconds with it', () => {
    expect(redisRetryDelay(50, noJitter)).toBe(5000);
    expect(redisRetryDelay(50, maxJitter)).toBe(6000);
  });

  it('never returns less than the base delay, even for attempt 0', () => {
    expect(redisRetryDelay(0, noJitter)).toBe(100);
  });

  it('adds jitter so instances do not reconnect in lockstep', () => {
    const delays = new Set(Array.from({ length: 50 }, () => redisRetryDelay(5)));
    expect(delays.size).toBeGreaterThan(1);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(1600);
      expect(delay).toBeLessThanOrEqual(1920);
    }
  });
});

describe('without a Redis connection', () => {
  it('reports not ready without trying to reach a server', async () => {
    expect(await checkRedisReadiness()).toEqual({ ready: false, reason: 'Redis is not connected' });
  });

  it('getRedis throws a clear error', () => {
    expect(() => getRedis()).toThrow('Redis is not connected');
  });

  it('disconnectRedis is a safe no-op and can be called repeatedly', async () => {
    await expect(disconnectRedis()).resolves.toBeUndefined();
    await expect(disconnectRedis()).resolves.toBeUndefined();
  });
});
