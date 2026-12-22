import { jest } from '@jest/globals';
import type { Server as SocketIOServer } from 'socket.io';
import { createLogger } from '../../../src/config/logger.js';
import {
  ADAPTER_CLIENT_OVERRIDES,
  attachRedisAdapter,
  DEFAULT_REALTIME_ADAPTER_KEY,
  type RedisAdapterClientLike,
} from '../../../src/realtime/redis-adapter.js';

function makeFakeRedis() {
  const errorHandlers: ((err: unknown) => void)[] = [];
  const quitCalls: jest.Mock<() => Promise<unknown>>[] = [];
  const created: RedisAdapterClientLike[] = [];

  const duplicate = jest.fn((_overrides?: Record<string, unknown>) => {
    const quit = jest.fn<() => Promise<unknown>>(() => Promise.resolve('OK'));
    quitCalls.push(quit);
    const client: RedisAdapterClientLike = {
      duplicate,
      on: (_event, listener) => {
        errorHandlers.push(listener);
        return client;
      },
      quit,
    };
    created.push(client);
    return client;
  });

  const base: RedisAdapterClientLike = {
    duplicate,
    on: () => base,
    quit: () => Promise.resolve('OK'),
  };

  return { base, duplicate, errorHandlers, quitCalls, created };
}

describe('attachRedisAdapter (G02)', () => {
  it('duplicates separate pub/sub clients, attaches error handlers, and closes both idempotently', async () => {
    const { base, duplicate, errorHandlers, quitCalls } = makeFakeRedis();
    const adapter = jest.fn();
    const io = { adapter } as unknown as SocketIOServer;

    const handle = attachRedisAdapter({
      io,
      redis: base,
      logger: createLogger({ level: 'silent' }),
    });

    expect(handle.keyPrefix).toBe(DEFAULT_REALTIME_ADAPTER_KEY);
    expect(duplicate).toHaveBeenCalledTimes(2);
    expect(duplicate).toHaveBeenNthCalledWith(1, {
      ...ADAPTER_CLIENT_OVERRIDES,
      connectionName: 'dailyride-socketio-pub',
    });
    expect(duplicate).toHaveBeenNthCalledWith(2, {
      ...ADAPTER_CLIENT_OVERRIDES,
      connectionName: 'dailyride-socketio-sub',
    });
    expect(errorHandlers).toHaveLength(2);
    expect(adapter).toHaveBeenCalledTimes(1);

    // Transient Redis error listeners must not throw.
    expect(() => errorHandlers[0]?.(new Error('transient blip'))).not.toThrow();

    // Even if one quit rejects, close() completes cleanly and quits both clients once.
    quitCalls[0]?.mockRejectedValueOnce(new Error('already closed'));
    await handle.close();
    await handle.close(); // idempotent
    expect(quitCalls[0]).toHaveBeenCalledTimes(1);
    expect(quitCalls[1]).toHaveBeenCalledTimes(1);
  });

  it('uses custom key prefix when provided', () => {
    const { base } = makeFakeRedis();
    const io = { adapter: jest.fn() } as unknown as SocketIOServer;
    const handle = attachRedisAdapter({
      io,
      redis: base,
      logger: createLogger({ level: 'silent' }),
      keyPrefix: 'dailyride:test:socket.io',
    });
    expect(handle.keyPrefix).toBe('dailyride:test:socket.io');
  });
});
