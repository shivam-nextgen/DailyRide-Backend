import { createAdapter } from '@socket.io/redis-adapter';
import type {
  AttachRedisAdapterOptions,
  RedisAdapterHandle,
} from '../interfaces/realtime.interface.js';

/** Default Redis key prefix scoping Socket.IO pub/sub channels. */
export const DEFAULT_REALTIME_ADAPTER_KEY = 'dailyride:socket.io';

/**
 * Overrides inherited from the fail-fast API Redis client (`@/config/redis.js`).
 * Socket.IO pub/sub connections call `psubscribe()` immediately at boot and must connect eagerly
 * with offline queueing enabled so transient reconnects never crash startup.
 */
export const ADAPTER_CLIENT_OVERRIDES = Object.freeze({
  lazyConnect: false,
  enableOfflineQueue: true,
  maxRetriesPerRequest: null,
});

/**
 * Attaches the official Socket.IO Redis adapter using dedicated `pub` and `sub` client
 * duplicates and installs non-fatal warning listeners for Redis reconnect events.
 */
export function attachRedisAdapter(options: AttachRedisAdapterOptions): RedisAdapterHandle {
  const keyPrefix = options.keyPrefix?.trim() || DEFAULT_REALTIME_ADAPTER_KEY;
  const pubClient = options.redis.duplicate({
    ...ADAPTER_CLIENT_OVERRIDES,
    connectionName: 'dailyride-socketio-pub',
  });
  const subClient = options.redis.duplicate({
    ...ADAPTER_CLIENT_OVERRIDES,
    connectionName: 'dailyride-socketio-sub',
  });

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
