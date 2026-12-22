import { getLogger } from '../../config/logger.js';

/** Minimal Redis surface needed for read-through caching (compatible with ioredis). */
export interface MapsCacheRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: 'EX', ttlSeconds: number): Promise<unknown>;
}

/** Cache interface for non-authoritative Maps lookup responses. */
export interface MapsCache {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

const DEFAULT_CACHE_PREFIX = 'dailyride:maps:cache:';

/**
 * Redis cache-aside store for Maps responses. Errors are logged and swallowed so a Redis blip
 * degrades to live provider lookups instead of failing user searches.
 */
export class RedisMapsCache implements MapsCache {
  constructor(
    private readonly getClient: () => MapsCacheRedisClient,
    private readonly prefix = DEFAULT_CACHE_PREFIX,
  ) {}

  async get<T>(key: string): Promise<T | undefined> {
    try {
      const raw = await this.getClient().get(`${this.prefix}${key}`);
      if (raw === null) return undefined;
      return JSON.parse(raw) as T;
    } catch (error) {
      getLogger().warn({ err: error }, 'Maps cache read failed');
      return undefined;
    }
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    try {
      await this.getClient().set(`${this.prefix}${key}`, JSON.stringify(value), 'EX', ttlSeconds);
    } catch (error) {
      getLogger().warn({ err: error }, 'Maps cache write failed');
    }
  }
}

/** Bounded in-memory cache for tests and local tools. */
export class InMemoryMapsCache implements MapsCache {
  private readonly entries = new Map<string, { value: string; expiresAtMs: number }>();

  constructor(
    private readonly maxEntries = 500,
    private readonly now: () => number = Date.now,
  ) {}

  get<T>(key: string): Promise<T | undefined> {
    const entry = this.entries.get(key);
    if (!entry) return Promise.resolve(undefined);
    if (this.now() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return Promise.resolve(undefined);
    }
    return Promise.resolve(JSON.parse(entry.value) as T);
  }

  set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, {
      value: JSON.stringify(value),
      expiresAtMs: this.now() + ttlSeconds * 1000,
    });
    return Promise.resolve();
  }
}
