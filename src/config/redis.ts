import { Redis } from 'ioredis';
import type { ReadinessResult } from '../modules/health/health.routes.js';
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
  const exponential = Math.min(RETRY_BASE_MS * 2 ** Math.max(attempt - 1, 0), RETRY_MAX_MS);
  return Math.round(exponential + exponential * 0.2 * random());
}

let client: Redis | undefined;

/**
 * Creates a client that does not connect until connect() is called.
 *
 * With the offline queue disabled, commands issued while Redis is down fail immediately
 * instead of piling up in memory and stalling requests. Callers treat Redis as a cache or
 * rate-limit store and must tolerate failures. BullMQ workers (G06) use their own
 * connections with different settings.
 */
export function createRedisClient(url: string): Redis {
  const redis = new Redis(url, {
    lazyConnect: true,
    connectionName: 'dailyride-api',
    connectTimeout: STARTUP_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (attempt) => redisRetryDelay(attempt),
  });

  // An 'error' listener is required, otherwise Node treats the event as an uncaught exception.
  redis.on('error', (err: Error) => getLogger().warn({ err }, 'Redis error'));
  redis.on('ready', () => getLogger().info('Redis ready'));
  redis.on('reconnecting', (delayMs: number) =>
    getLogger().warn({ delayMs }, 'Redis reconnecting'),
  );
  redis.on('end', () => getLogger().info('Redis connection closed'));
  return redis;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${String(ms)} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

/** Returns the shared client. Throws if connectRedis() has not completed. */
export function getRedis(): Redis {
  if (!client) throw new Error('Redis is not connected');
  return client;
}

/** Gracefully closes the shared client (sends QUIT). Safe to call more than once. */
export async function disconnectRedis(): Promise<void> {
  const redis = client;
  client = undefined;
  if (!redis) return;
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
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
