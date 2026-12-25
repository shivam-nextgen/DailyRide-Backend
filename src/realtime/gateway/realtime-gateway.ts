import { Server as SocketIOServer, type Namespace } from 'socket.io';
import { SocketConnectionTracker } from '../core/connection-tracker.js';
import { attachRedisAdapter } from '../core/redis-adapter.js';
import { isSocketOriginAllowed, RIDES_NAMESPACE, userRoom } from '../core/rooms.js';
import { createSocketAuthMiddleware } from '../core/socket-auth.middleware.js';
import type {
  AuthenticatedSocketData,
  RealtimeGateway,
  RealtimeGatewayOptions,
  RealtimeServer,
  RealtimeServerOptions,
} from '../interfaces/realtime.interface.js';
import {
  createNamespacePublisher,
  createNoopRealtimePublisher,
} from '../publishers/realtime-publisher.js';

/** Default per-pod global active Socket.IO connection ceiling. */
export const DEFAULT_MAX_SOCKET_CONNECTIONS = 10_000;
/** Default concurrent Socket.IO connections permitted per user principal. */
export const DEFAULT_MAX_CONNECTIONS_PER_USER = 5;
/** Maximum Socket.IO incoming payload buffer size (64 KiB). */
export const DEFAULT_MAX_HTTP_BUFFER_BYTES = 64 * 1024;

/**
 * Attaches a hardened multi-namespace Socket.IO gateway supporting pluggable domain features
 * (tracking, chat, delivery, admin ops), optional Redis pub/sub scaling, and graceful shutdown.
 */
export function createRealtimeGateway(
  options: RealtimeGatewayOptions,
  tracker?: SocketConnectionTracker,
): RealtimeGateway {
  const io = new SocketIOServer(options.httpServer, {
    serveClient: false,
    maxHttpBufferSize: DEFAULT_MAX_HTTP_BUFFER_BYTES,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    connectTimeout: 10_000,
    cors: {
      origin: (origin, callback) => {
        if (isSocketOriginAllowed(origin, options.allowedOrigins)) {
          callback(null, true);
        } else {
          callback(new Error('FORBIDDEN_ORIGIN'), false);
        }
      },
      credentials: true,
    },
  });

  const adapterHandle = options.redisAdapter
    ? attachRedisAdapter({
        io,
        redis: options.redisAdapter.redis,
        logger: options.logger,
        ...(options.redisAdapter.keyPrefix ? { keyPrefix: options.redisAdapter.keyPrefix } : {}),
      })
    : null;

  const namespaces = new Map<string, Namespace>();

  for (const spec of options.namespaces) {
    const ns = io.of(spec.path);
    namespaces.set(spec.path, ns);

    if (spec.authMiddleware) {
      ns.use((socket, next) => {
        void spec.authMiddleware!(socket, next);
      });
    }

    ns.on('connection', (socket) => {
      const auth = (socket.data as Partial<AuthenticatedSocketData>).auth;
      if (auth) {
        void socket.join(userRoom(auth.userId));
        options.logger.debug(
          { namespace: spec.path, socketId: socket.id, userId: auth.userId, role: auth.role },
          'Realtime socket connected',
        );
      } else {
        options.logger.debug(
          { namespace: spec.path, socketId: socket.id },
          'Realtime socket connected',
        );
      }

      socket.on('disconnect', (reason) => {
        tracker?.release(socket.id);
        options.logger.debug(
          { namespace: spec.path, socketId: socket.id, userId: auth?.userId, reason },
          'Realtime socket disconnected',
        );
      });

      for (const feature of spec.features ?? []) {
        feature.register(socket, ns);
      }
      spec.onConnection?.(socket, ns);
    });
  }

  return {
    io,
    getNamespace(path) {
      return namespaces.get(path);
    },
    publisher(namespacePath = RIDES_NAMESPACE) {
      const ns = namespaces.get(namespacePath);
      return ns ? createNamespacePublisher(ns) : createNoopRealtimePublisher();
    },
    async close() {
      for (const ns of namespaces.values()) {
        ns.emit('server:shutdown', { reason: 'restarting' });
        ns.disconnectSockets(true);
      }
      await io.close();
      await adapterHandle?.close();
    },
  };
}

/**
 * Convenience factory mounting the authenticated passenger/driver `/rides` namespace onto
 * `createRealtimeGateway` with connection caps and feature plugins.
 */
export function createRealtimeServer(options: RealtimeServerOptions): RealtimeServer {
  const tracker = new SocketConnectionTracker({
    maxTotal: options.maxConnectionsTotal ?? DEFAULT_MAX_SOCKET_CONNECTIONS,
    maxPerUser: options.maxConnectionsPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER,
  });

  const authMiddleware = createSocketAuthMiddleware({
    accessTokens: options.accessTokens,
    revocations: options.revocations,
    tracker,
    allowedOrigins: options.allowedOrigins,
  });

  const gateway = createRealtimeGateway(
    {
      httpServer: options.httpServer,
      allowedOrigins: options.allowedOrigins,
      logger: options.logger,
      ...(options.redisAdapter ? { redisAdapter: options.redisAdapter } : {}),
      namespaces: [
        {
          path: RIDES_NAMESPACE,
          authMiddleware: (socket, next) => authMiddleware(socket, next),
          ...(options.features ? { features: options.features } : {}),
          ...(options.onConnection
            ? { onConnection: (socket) => options.onConnection!(socket) }
            : {}),
        },
      ],
    },
    tracker,
  );

  const ridesNamespace = gateway.getNamespace(RIDES_NAMESPACE)!;
  return {
    io: gateway.io,
    ridesNamespace,
    tracker,
    publisher: gateway.publisher(RIDES_NAMESPACE),
    close: () => gateway.close(),
  };
}
