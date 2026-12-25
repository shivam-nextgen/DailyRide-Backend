import { jest } from '@jest/globals';
import { createServer } from 'node:http';
import { Types } from 'mongoose';
import { z } from 'zod';
import { createLogger } from '@/config/logger.js';
import type { AdminTokenService } from '@/modules/admin/index.js';
import {
  ADMIN_NAMESPACE,
  ADMIN_ROOM,
  chatRoom,
  createAdminSocketAuthMiddleware,
  createNamespacePublisher,
  createNoopRealtimePublisher,
  createRealtimeGateway,
  deliveryRoom,
  registerValidatedEvent,
  SocketConnectionTracker,
  userRoom,
  type AdminAuthenticatedSocketData,
  type RoomSocketLike,
  type SocketAck,
} from '@/realtime/index.js';
import { InMemoryRateLimiter } from '@/services/rate-limiter.js';

describe('realtime gateway, event adapter & multi-feature rooms', () => {
  it('formats canonical room names for chat, delivery, and admin channels', () => {
    expect(chatRoom('t_123')).toBe('chat:t_123');
    expect(deliveryRoom('d_456')).toBe('delivery:d_456');
    expect(ADMIN_NAMESPACE).toBe('/admin');
    expect(ADMIN_ROOM).toBe('admin');
  });

  it('registerValidatedEvent enforces auth, Zod schema, and per-event rate limits uniformly', async () => {
    const listeners = new Map<string, (payload: unknown, ack?: (res: SocketAck) => void) => void>();
    const socket: RoomSocketLike = {
      data: {
        auth: {
          userId: new Types.ObjectId().toHexString(),
          role: 'passenger',
          sessionId: new Types.ObjectId().toHexString(),
        },
      },
      on: (event, listener) => {
        listeners.set(event, listener);
      },
      join: jest.fn(() => Promise.resolve()),
      leave: jest.fn(() => Promise.resolve()),
    };

    const handler = jest.fn(() => ({ ok: true as const }));
    registerValidatedEvent({
      socket,
      event: 'chat:send',
      schema: z.object({ text: z.string().min(1) }).strict(),
      rateLimit: {
        limiter: new InMemoryRateLimiter(),
        name: 'chat-send',
        limit: 1,
        windowSeconds: 60,
      },
      handler,
    });

    const emit = (payload: unknown) =>
      new Promise<SocketAck>((resolve) => {
        listeners.get('chat:send')?.(payload, resolve);
      });

    expect(await emit({ text: '' })).toEqual({ ok: false, reason: 'invalid_payload' });
    expect(handler).not.toHaveBeenCalled();

    expect(await emit({ text: 'hello' })).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);

    expect(await emit({ text: 'flood' })).toEqual({ ok: false, reason: 'rate_limited' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('createAdminSocketAuthMiddleware validates admin JWTs separately from end-user tokens', async () => {
    const tracker = new SocketConnectionTracker({ maxTotal: 5, maxPerUser: 2 });
    const adminTokens: Pick<AdminTokenService, 'verify'> = {
      verify: () =>
        Promise.resolve({ adminId: 'adm_1', issuedAtSeconds: 1_700_000_000, tokenVersion: 3 }),
    };
    const middleware = createAdminSocketAuthMiddleware({
      adminTokens,
      tracker,
      allowedOrigins: ['https://admin.dailyride.in'],
    });

    const socket = {
      id: 'sock_adm',
      handshake: {
        auth: { token: 'admin.jwt.token' },
        headers: { origin: 'https://admin.dailyride.in' },
      },
      data: {} as Partial<AdminAuthenticatedSocketData>,
    };
    const next = jest.fn();
    await middleware(socket, next);

    expect(next).toHaveBeenCalledWith();
    expect(socket.data.adminAuth).toEqual({ adminId: 'adm_1', tokenVersion: 3 });
  });

  it('createRealtimeGateway mounts multiple namespaces and creates scoped publishers', async () => {
    const httpServer = createServer();
    const gateway = createRealtimeGateway({
      httpServer,
      allowedOrigins: [],
      logger: createLogger({ level: 'silent' }),
      namespaces: [{ path: '/rides' }, { path: '/admin' }],
    });

    const emit = jest.fn();
    const to = jest.fn().mockReturnValue({ emit });
    const pub = createNamespacePublisher({ to } as never);
    pub.emitToUser('u1', 'booking:update', { status: 'confirmed' });
    pub.emitToRoom(chatRoom('c1'), 'chat:message', { text: 'hi' });
    pub.emitToAdmin('sos:alert', { alertId: 'a1' });

    expect(to).toHaveBeenNthCalledWith(1, userRoom('u1'));
    expect(to).toHaveBeenNthCalledWith(2, 'chat:c1');
    expect(to).toHaveBeenNthCalledWith(3, ADMIN_ROOM);
    expect(emit).toHaveBeenCalledTimes(3);

    expect(() => createNoopRealtimePublisher().emitToUser('u1', 'x', {})).not.toThrow();
    expect(gateway.getNamespace('/rides')).toBeDefined();
    expect(gateway.getNamespace('/admin')).toBeDefined();
    expect(gateway.getNamespace('/missing')).toBeUndefined();

    await gateway.close();
  });
});
