import type { Server as HttpServer } from 'node:http';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { Server as SocketIOServer, type Namespace, type Socket } from 'socket.io';
import type { AccessTokenClaims, AccessTokenService } from '../modules/auth/access-token.js';
import type { SessionRevocations } from '../modules/auth/session-revocations.js';
import { attachRedisAdapter, type RedisAdapterHandle } from './redis-adapter.js';
import {
  extractHandshakeToken,
  isSocketOriginAllowed,
  RIDES_NAMESPACE,
  SocketConnectionTracker,
  userRoom,
} from './rooms.js';

export const DEFAULT_MAX_SOCKET_CONNECTIONS = 10_000;
export const DEFAULT_MAX_CONNECTIONS_PER_USER = 5;
export const DEFAULT_MAX_HTTP_BUFFER_BYTES = 64 * 1024;

export interface AuthenticatedSocketData {
  auth: AccessTokenClaims;
}

export interface SocketHandshakeLike {
  auth?: unknown;
  headers?: { authorization?: unknown; origin?: unknown };
}

/**
 * Pure Socket.IO authentication middleware factory (reusable by tests without starting a socket).
 * Rejects missing, malformed, expired, wrong-audience, and revoked tokens cleanly.
 */
export function createSocketAuthMiddleware(deps: {
  accessTokens: Pick<AccessTokenService, 'verify'>;
  revocations: Pick<SessionRevocations, 'isRevoked'>;
  tracker: SocketConnectionTracker;
  allowedOrigins: readonly string[];
}) {
  return async (
    socket: {
      id: string;
      handshake: SocketHandshakeLike;
      data: Partial<AuthenticatedSocketData>;
    },
    next: (err?: Error) => void,
  ): Promise<void> => {
    try {
      const originHeader = socket.handshake.headers?.origin;
      const origin = typeof originHeader === 'string' ? originHeader : undefined;
      if (!isSocketOriginAllowed(origin, deps.allowedOrigins)) {
        next(new Error('FORBIDDEN_ORIGIN'));
        return;
      }

      const token = extractHandshakeToken({
        auth: socket.handshake.auth,
        authorizationHeader: socket.handshake.headers?.authorization,
      });
      if (!token) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const claims = await deps.accessTokens.verify(token);
      if (await deps.revocations.isRevoked(claims.sessionId)) {
        next(new Error('UNAUTHORIZED'));
        return;
      }

      const acquired = deps.tracker.tryAcquire(socket.id, claims.userId);
      if (!acquired.allowed) {
        next(new Error(acquired.reason === 'global_limit' ? 'SERVER_BUSY' : 'CONNECTION_LIMIT'));
        return;
      }

      socket.data.auth = claims;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  };
}

export interface RealtimeServerOptions {
  httpServer: HttpServer;
  accessTokens: Pick<AccessTokenService, 'verify'>;
  revocations: Pick<SessionRevocations, 'isRevoked'>;
  allowedOrigins: readonly string[];
  logger: Logger;
  maxConnectionsTotal?: number;
  maxConnectionsPerUser?: number;
  /** Enables multi-instance room/event delivery via Redis pub/sub (G02). */
  redisAdapter?: { redis: Redis; keyPrefix?: string };
  /** Hook called for each newly authenticated socket on `/rides` (used by G03/G04 handlers). */
  onConnection?: (socket: Socket) => void;
}

export interface RealtimeServer {
  readonly io: SocketIOServer;
  readonly ridesNamespace: Namespace;
  readonly tracker: SocketConnectionTracker;
  /** Gracefully disconnects active sockets and closes the Socket.IO server. */
  close(): Promise<void>;
}

/**
 * Attaches a hardened Socket.IO server with the authenticated `/rides` namespace, origin
 * allowlist, global + per-user connection limits, and graceful shutdown.
 */
export function createRealtimeServer(options: RealtimeServerOptions): RealtimeServer {
  const tracker = new SocketConnectionTracker({
    maxTotal: options.maxConnectionsTotal ?? DEFAULT_MAX_SOCKET_CONNECTIONS,
    maxPerUser: options.maxConnectionsPerUser ?? DEFAULT_MAX_CONNECTIONS_PER_USER,
  });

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

  const ridesNamespace = io.of(RIDES_NAMESPACE);
  const adapterHandle: RedisAdapterHandle | null = options.redisAdapter
    ? attachRedisAdapter({
        io,
        redis: options.redisAdapter.redis,
        logger: options.logger,
        ...(options.redisAdapter.keyPrefix ? { keyPrefix: options.redisAdapter.keyPrefix } : {}),
      })
    : null;
  const authMiddleware = createSocketAuthMiddleware({
    accessTokens: options.accessTokens,
    revocations: options.revocations,
    tracker,
    allowedOrigins: options.allowedOrigins,
  });

  ridesNamespace.use((socket, next) => {
    void authMiddleware(socket, next);
  });

  ridesNamespace.on('connection', (socket) => {
    const auth = (socket.data as AuthenticatedSocketData).auth;
    void socket.join(userRoom(auth.userId));
    options.logger.debug(
      { socketId: socket.id, userId: auth.userId, role: auth.role },
      'Realtime socket connected',
    );

    socket.on('disconnect', (reason) => {
      tracker.release(socket.id);
      options.logger.debug(
        { socketId: socket.id, userId: auth.userId, reason },
        'Realtime socket disconnected',
      );
    });

    options.onConnection?.(socket);
  });

  return {
    io,
    ridesNamespace,
    tracker,
    async close() {
      ridesNamespace.emit('server:shutdown', { reason: 'restarting' });
      ridesNamespace.disconnectSockets(true);
      await io.close();
      await adapterHandle?.close();
    },
  };
}
