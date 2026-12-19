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
}
