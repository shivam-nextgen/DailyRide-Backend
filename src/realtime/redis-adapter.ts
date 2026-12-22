import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Server as SocketIOServer } from 'socket.io';

export const DEFAULT_REALTIME_ADAPTER_KEY = 'dailyride:socket.io';

export interface RedisAdapterClientLike {
  duplicate(): RedisAdapterClientLike;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  quit(): Promise<unknown>;
}

export interface AttachRedisAdapterOptions {
  io: SocketIOServer;
  redis: Redis | RedisAdapterClientLike;
  logger: Logger;
  keyPrefix?: string;
}

export interface RedisAdapterHandle {
  readonly keyPrefix: string;
  close(): Promise<void>;
}

/**
 * Attaches the official Socket.IO Redis adapter using two dedicated duplicated connections
 * (`pub` and `sub`) because a subscribed Redis client cannot execute regular commands.
 * Attaches error listeners on both clients so transient Redis disconnects never crash the process.
 */
export function attachRedisAdapter(options: AttachRedisAdapterOptions): RedisAdapterHandle {
  const keyPrefix = options.keyPrefix?.trim() || DEFAULT_REALTIME_ADAPTER_KEY;
  const pubClient = options.redis.duplicate();
  const subClient = options.redis.duplicate();

  const onError = (role: 'pub' | 'sub') => (err: unknown) => {
    options.logger.warn({ err, role, keyPrefix }, 'Socket.IO Redis adapter client error');
  };
  pubClient.on('error', onError('pub'));
  subClient.on('error', onError('sub'));

  options.io.adapter(createAdapter(pubClient, subClient, { key: keyPrefix }));

  let closed = false;
  return {
    keyPrefix,
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([pubClient.quit(), subClient.quit()]);
    },
  };
}
