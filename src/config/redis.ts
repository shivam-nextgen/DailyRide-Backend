import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { ReadinessResult } from '@/types/health.js';
import { computeBackoffDelay, withTimeout } from '@/utils/resilience.js';
import type { Env } from './env.js';
import { getLogger } from './logger.js';

const STARTUP_TIMEOUT_MS = 5000;
const COMMAND_TIMEOUT_MS = 2000;
const RETRY_BASE_MS = 100;
const RETRY_MAX_MS = 5000;

/**
 * Reconnect delay in milliseconds for the Nth consecutive failed attempt: exponential backoff
 * from 100 ms, capped at 5 s, plus up to 20% random jitter so that many instances do not
 * reconnect at the same instant after an outage. Retries never stop, so the client recovers
 * whenever Redis comes back.
 */
export function redisRetryDelay(attempt: number, random: () => number = Math.random): number {
  return computeBackoffDelay(
    attempt,
    { baseDelayMs: RETRY_BASE_MS, maxDelayMs: RETRY_MAX_MS },
    random,
  );
}

/**
 * Attaches mandatory lifecycle listeners (`error`, `ready`, `reconnecting`, `end`) to an ioredis
 * instance so transient Redis outages never raise unhandled `'error'` events.
 */
export function attachRedisEventListeners(
  redis: Redis,
  options: { connectionName: string; logger?: Logger | undefined },
): void {
  const log = options.logger ?? getLogger();
  const { connectionName } = options;
  redis.on('error', (err: Error) => log.warn({ err, connectionName }, 'Redis error'));
  redis.on('ready', () => log.info({ connectionName }, 'Redis ready'));
  redis.on('reconnecting', (delayMs: number) =>
    log.warn({ delayMs, connectionName }, 'Redis reconnecting'),
  );
  redis.on('end', () => log.info({ connectionName }, 'Redis connection closed'));
}

/** Gracefully closes an ioredis connection (`QUIT` with `disconnect()` fallback). */
export async function closeRedisConnection(
  redis: Pick<Redis, 'quit' | 'disconnect'>,
): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

let client: Redis | undefined;

/**
 * Creates a client that does not connect until `connect()` is called.
 *
 * With the offline queue disabled, commands issued while Redis is down fail immediately
 * instead of piling up in memory and stalling requests. Callers treat Redis as a cache or
 * rate-limit store and must tolerate failures. BullMQ workers use their own connections.
 */
export function createRedisClient(url: string): Redis {
  const connectionName = 'dailyride-api';
  const redis = new Redis(url, {
    lazyConnect: true,
    connectionName,
    connectTimeout: STARTUP_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (attempt) => redisRetryDelay(attempt),
  });
  attachRedisEventListeners(redis, { connectionName });
  return redis;
}

/**
 * Connects the shared client. Rejects if Redis is not reachable within the startup timeout,
 * so the process fails fast at boot. After the first successful connection, outages are
 * handled by automatic reconnection.
 */
export async function connectRedis(env: Pick<Env, 'REDIS_URL'>): Promise<Redis> {
  if (client) return client;
  const redis = createRedisClient(env.REDIS_URL);
  try {
    await withTimeout(redis.connect(), STARTUP_TIMEOUT_MS);
  } catch (err) {
    redis.disconnect(); // stops the background reconnect loop
    throw new Error('Could not connect to Redis', { cause: err });
  }
  client = redis;
  return redis;
}

/** Returns the shared client. Throws if `connectRedis()` has not completed. */
export function getRedis(): Redis {
  if (!client) throw new Error('Redis is not connected');
  return client;
}

/** Gracefully closes the shared client (sends QUIT). Safe to call more than once. */
export async function disconnectRedis(): Promise<void> {
  const redis = client;
  client = undefined;
  if (!redis) return;
  await closeRedisConnection(redis);
}

/** Checks that Redis is connected and answers PING. Uses the shared client by default. */
export async function checkRedisReadiness(
  target: Redis | undefined = client,
): Promise<ReadinessResult> {
  if (!target || target.status !== 'ready') {
    return { ready: false, reason: 'Redis is not connected' };
  }
  try {
    const reply = await target.ping();
    return reply === 'PONG' ? { ready: true } : { ready: false, reason: 'Redis is unhealthy' };
  } catch (err) {
    getLogger().warn({ err }, 'Redis readiness check failed');
    return { ready: false, reason: 'Redis is unreachable' };
  }
}
