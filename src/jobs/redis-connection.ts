import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  attachRedisEventListeners,
  closeRedisConnection,
  redisRetryDelay,
} from '@/config/redis.js';

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;

export interface BullMQConnectionOptions {
  /** Redis connection label shown in CLIENT LIST for observability. */
  connectionName?: string;
  /** Optional Pino logger for connection lifecycle events. */
  logger?: Logger;
  /** Override connect timeout in ms (defaults to 5000). */
  connectTimeoutMs?: number;
}

/**
 * Creates a dedicated Redis connection configured specifically for BullMQ queues/workers.
 *
 * Unlike the API cache client (`src/config/redis.ts`), BullMQ blocking workers require:
 * - `maxRetriesPerRequest: null` so blocking commands (`BZPOPMIN`, etc.) never abort mid-wait.
 * - `enableOfflineQueue: true` so queue operations survive brief Redis reconnects cleanly.
 *
 * Uses `lazyConnect: true` so callers control startup order and tests can construct/inspect
 * connections without opening a socket.
 */
export function createBullMQRedisConnection(
  url: string,
  options: BullMQConnectionOptions = {},
): Redis {
  const connectionName = options.connectionName ?? 'dailyride-bullmq';
  const redis = new Redis(url, {
    lazyConnect: true,
    connectionName,
    connectTimeout: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    retryStrategy: (attempt) => redisRetryDelay(attempt),
  });
  attachRedisEventListeners(redis, { connectionName, logger: options.logger });
  return redis;
}

/**
 * Gracefully closes a dedicated BullMQ Redis connection (QUIT with disconnect fallback).
 * Safe to invoke multiple times.
 */
export async function closeBullMQConnection(
  redis: Pick<Redis, 'quit' | 'disconnect'>,
): Promise<void> {
  await closeRedisConnection(redis);
}
