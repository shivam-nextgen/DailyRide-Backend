import type { Redis } from 'ioredis';

/**
 * Counts events per key in a fixed time window, for limits such as "5 codes per mobile per hour".
 * The counter must be shared by every API instance, so production uses Redis. A key is created by its
 * first event, expires when its window ends, and the window starts at that first event.
 */
export interface RateLimitResult {
  /** True while the count is within the limit. */
  allowed: boolean;
  /** Events still allowed in this window. */
  remaining: number;
  /** Seconds until the window ends and the counter resets. */
  retryAfterSeconds: number;
}

export interface RateLimit {
  limit: number;
  windowSeconds: number;
}

export interface RateLimiter {
  /** Counts one event for `key` and says whether it is allowed. Rejects if the counter is unavailable. */
  consume(key: string, rule: RateLimit): Promise<RateLimitResult>;
  /**
   * Optional: returns one previously consumed slot for `key` (for example when an SMS gateway fails
   * to deliver an OTP so failed sends do not burn the user's hourly allowance). Never goes below 0.
   */
  refund?(key: string): Promise<void>;
}

/**
 * INCR and EXPIRE in one atomic step, so a crash between them cannot leave a counter that never expires.
 * Returns the new count and the seconds to live.
 */
const CONSUME_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
if ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

/**
 * Atomically decrements a counter without removing its TTL, deleting the key once it reaches 0.
 * Never lets the counter go negative.
 */
const REFUND_SCRIPT = `
local val = redis.call('GET', KEYS[1])
if not val then
  return 0
end
local count = tonumber(val)
if count <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
return redis.call('DECR', KEYS[1])
`;

export class RedisRateLimiter implements RateLimiter {
  /** `redis` is a function so the shared client is looked up when needed, not when the app is built. */
  constructor(
    private readonly redis: () => Redis,
    private readonly prefix = 'dailyride:rl:',
  ) {}

  async consume(key: string, { limit, windowSeconds }: RateLimit): Promise<RateLimitResult> {
    const reply = (await this.redis().eval(
      CONSUME_SCRIPT,
      1,
      `${this.prefix}${key}`,
      String(windowSeconds),
    )) as [number, number];
    const [count, ttl] = reply;
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfterSeconds: Math.max(1, ttl),
    };
  }

  async refund(key: string): Promise<void> {
    await this.redis().eval(REFUND_SCRIPT, 1, `${this.prefix}${key}`);
  }
}

/** Single-process limiter for tests and local tools. It does not share state between instances. */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  consume(key: string, { limit, windowSeconds }: RateLimit): Promise<RateLimitResult> {
    const now = this.now();
    let entry = this.windows.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowSeconds * 1000 };
      this.windows.set(key, entry);
    }
    entry.count += 1;
    return Promise.resolve({
      allowed: entry.count <= limit,
      remaining: Math.max(0, limit - entry.count),
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    });
  }

  refund(key: string): Promise<void> {
    const entry = this.windows.get(key);
    if (!entry) return Promise.resolve();
    if (entry.count <= 1) {
      this.windows.delete(key);
    } else {
      entry.count -= 1;
    }
    return Promise.resolve();
  }
}
