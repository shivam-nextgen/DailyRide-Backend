import type { Logger } from 'pino';
import { getLogger } from '../../config/logger.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { MapsProviderError, type MapsOperation } from './maps-provider.js';
import {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  InMemoryCircuitBreaker,
  type CircuitBreaker,
  type CircuitBreakerConfig,
  type MapsQuotaObserver,
} from './resilient-maps-provider.js';

/** Minimal Redis surface needed by Maps resilience helpers (compatible with ioredis). */
export interface MapsRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, px: 'PX', ttlMs: number): Promise<unknown>;
  set(key: string, value: string, px: 'PX', ttlMs: number, nx: 'NX'): Promise<string | null>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  del(...keys: string[]): Promise<number>;
}

export interface RedisCircuitBreakerOptions {
  config?: CircuitBreakerConfig;
  keyPrefix?: string;
  /** How long one half-open probe holds the single-probe lock before another instance may retry. */
  probeLeaseMs?: number;
  now?: () => number;
  logger?: Logger;
}

const DEFAULT_CB_PREFIX = 'dailyride:maps:cb:';
const DEFAULT_PROBE_LEASE_MS = 10_000;

/**
 * Multi-instance circuit breaker backed by Redis.
 *
 * All API instances share failure count, open state, and a single-probe lock during half-open
 * recovery. If Redis is temporarily unreachable, it degrades to a local `InMemoryCircuitBreaker`
 * so Maps requests stay protected without hard-failing on Redis blips.
 */
export class RedisCircuitBreaker implements CircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private readonly prefix: string;
  private readonly probeLeaseMs: number;
  private readonly fallback: InMemoryCircuitBreaker;
  private readonly loggerOverride: Logger | undefined;
  private localProbe = false;

  constructor(
    private readonly getClient: () => MapsRedisClient,
    options: RedisCircuitBreakerOptions = {},
  ) {
    this.config = options.config ?? DEFAULT_CIRCUIT_BREAKER_CONFIG;
    this.prefix = options.keyPrefix ?? DEFAULT_CB_PREFIX;
    this.probeLeaseMs = options.probeLeaseMs ?? DEFAULT_PROBE_LEASE_MS;
    this.fallback = new InMemoryCircuitBreaker(this.config, options.now ?? Date.now);
    this.loggerOverride = options.logger;
  }

  private get logger(): Logger {
    return this.loggerOverride ?? getLogger();
  }

  private get openKey(): string {
    return `${this.prefix}open`;
  }

  private get halfOpenKey(): string {
    return `${this.prefix}half_open`;
  }

  private get probeKey(): string {
    return `${this.prefix}probe`;
  }

  private get failuresKey(): string {
    return `${this.prefix}failures`;
  }

  private async openCircuit(redis: MapsRedisClient): Promise<void> {
    const resetMs = this.config.resetTimeoutMs;
    await Promise.all([
      redis.set(this.openKey, '1', 'PX', resetMs),
      // Kept longer than openKey so the first request after cooldown enters half-open single-probe mode.
      redis.set(this.halfOpenKey, '1', 'PX', resetMs * 3),
      redis.del(this.probeKey),
    ]);
  }

  async allowRequest(): Promise<boolean> {
    try {
      const redis = this.getClient();
      const [isOpen, isHalfOpen] = await Promise.all([
        redis.get(this.openKey),
        redis.get(this.halfOpenKey),
      ]);
      if (isOpen !== null) return false;
      if (isHalfOpen !== null) {
        const acquired = await redis.set(this.probeKey, '1', 'PX', this.probeLeaseMs, 'NX');
        if (acquired === 'OK') {
          this.localProbe = true;
          return true;
        }
        return false;
      }
      return true;
    } catch (error) {
      this.logger.warn({ err: error }, 'Maps Redis circuit breaker unavailable; using fallback');
      return this.fallback.allowRequest();
    }
  }

  async onSuccess(): Promise<void> {
    this.localProbe = false;
    this.fallback.onSuccess();
    try {
      const redis = this.getClient();
      await redis.del(this.failuresKey, this.openKey, this.halfOpenKey, this.probeKey);
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not reset Maps Redis circuit breaker');
    }
  }

  async onFailure(): Promise<void> {
    const wasProbe = this.localProbe;
    this.localProbe = false;
    try {
      const redis = this.getClient();
      if (wasProbe) {
        await this.openCircuit(redis);
        return;
      }
      const failures = await redis.incr(this.failuresKey);
      if (failures === 1) {
        await redis.expire(
          this.failuresKey,
          Math.max(10, Math.ceil((this.config.resetTimeoutMs * 2) / 1000)),
        );
      }
      if (failures >= this.config.failureThreshold) {
        await this.openCircuit(redis);
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not record Maps circuit breaker failure in Redis');
      this.fallback.onFailure();
    }
  }

  async releaseProbe(): Promise<void> {
    const wasProbe = this.localProbe;
    this.localProbe = false;
    this.fallback.releaseProbe();
    if (!wasProbe) return;
    try {
      const redis = this.getClient();
      await this.openCircuit(redis);
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not release Maps Redis circuit breaker probe');
    }
  }
}

export type MapsDailyLimits = Partial<Record<MapsOperation | 'total', number>>;

export interface RedisMapsQuotaOptions {
  /** Optional hard daily limits (UTC day) per operation and/or overall `total`. */
  dailyLimits?: MapsDailyLimits;
  keyPrefix?: string;
  /** Warn once when usage reaches this fraction of a configured daily limit. Default 0.8. */
  warnRatio?: number;
  /** If true, refuse Maps calls when Redis quota counters are unreachable. Default false. */
  failClosed?: boolean;
  clock?: Clock;
  logger?: Logger;
}

const DEFAULT_QUOTA_PREFIX = 'dailyride:maps:quota:';
const QUOTA_KEY_TTL_SECONDS = 3 * 24 * 3600; // keep 3 UTC days for debugging/inspection

/**
 * Tracks daily Maps API usage in Redis (per operation and total), logs an 80% warning, and
 * optionally enforces hard daily caps before calling the paid provider.
 * Stores only date, operation name and integer counts — never coordinates, queries, or keys.
 */
export class RedisMapsQuotaObserver implements MapsQuotaObserver {
  private readonly limits: MapsDailyLimits;
  private readonly prefix: string;
  private readonly warnRatio: number;
  private readonly failClosed: boolean;
  private readonly clock: Clock;
  private readonly loggerOverride: Logger | undefined;

  constructor(
    private readonly getClient: () => MapsRedisClient,
    options: RedisMapsQuotaOptions = {},
  ) {
    this.limits = options.dailyLimits ?? {};
    this.prefix = options.keyPrefix ?? DEFAULT_QUOTA_PREFIX;
    this.warnRatio = options.warnRatio ?? 0.8;
    this.failClosed = options.failClosed ?? false;
    this.clock = options.clock ?? systemClock;
    this.loggerOverride = options.logger;
  }

  private get logger(): Logger {
    return this.loggerOverride ?? getLogger();
  }

  private dayKey(): string {
    return this.clock.now().toISOString().slice(0, 10);
  }

  private async incrementWithTtl(redis: MapsRedisClient, key: string): Promise<number> {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, QUOTA_KEY_TTL_SECONDS);
    return count;
  }

  private checkLimit(bucket: MapsOperation | 'total', count: number): void {
    const limit = this.limits[bucket];
    if (limit === undefined || limit <= 0) return;
    const warnAt = Math.ceil(limit * this.warnRatio);
    if (count === warnAt) {
      this.logger.warn({ bucket, count, limit }, 'Maps daily quota nearing limit');
    }
    if (count > limit) {
      this.logger.error({ bucket, count, limit }, 'Maps daily quota limit reached');
      throw new MapsProviderError('QUOTA_EXCEEDED', `Maps daily quota exceeded for ${bucket}`);
    }
  }

  async beforeCall(operation: MapsOperation): Promise<void> {
    const day = this.dayKey();
    let totalCount: number;
    let opCount: number;
    try {
      const redis = this.getClient();
      [totalCount, opCount] = await Promise.all([
        this.incrementWithTtl(redis, `${this.prefix}${day}:total`),
        this.incrementWithTtl(redis, `${this.prefix}${day}:${operation}`),
      ]);
    } catch (error) {
      this.logger.warn({ err: error, operation }, 'Maps quota counter unavailable');
      if (this.failClosed) {
        throw new MapsProviderError('UNAVAILABLE', 'Maps quota store unavailable');
      }
      return;
    }

    this.checkLimit('total', totalCount);
    this.checkLimit(operation, opCount);
  }
}
