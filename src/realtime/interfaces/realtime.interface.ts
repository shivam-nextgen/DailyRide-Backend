import type { Server as HttpServer } from 'node:http';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { Namespace, Server as SocketIOServer, Socket } from 'socket.io';
import type {
  AccessTokenClaims,
  AccessTokenService,
  SessionRevocations,
} from '@/modules/auth/index.js';
import type { AdminTokenService } from '@/modules/admin/index.js';
import type { RateLimiter } from '@/services/rate-limiter.js';

/** Standard acknowledgement envelope returned to Socket.IO event emitters. */
export type SocketAck<T = undefined> = T extends undefined
  ? { ok: boolean; reason?: string }
  : { ok: true; data: T } | { ok: false; reason: string };

/** Backwards-compatible alias for `driver:location` acknowledgements. */
export type LocationAck = SocketAck;
/** Backwards-compatible alias for room join/leave acknowledgements. */
export type RoomAck = SocketAck;

/** Authenticated user claims attached to `socket.data.auth` on user-facing namespaces. */
export interface AuthenticatedSocketData {
  auth: AccessTokenClaims;
}

/** Authenticated admin claims attached to `socket.data.adminAuth` on `/admin`. */
export interface AdminAuthenticatedSocketData {
  adminAuth: { adminId: string; tokenVersion: number };
}

/** Minimal Socket.IO handshake fields needed by auth middleware tests and adapters. */
export interface SocketHandshakeLike {
  auth?: unknown;
  headers?: { authorization?: unknown; origin?: unknown };
}

/** Minimal socket contract required by room-management handlers (testable without live sockets). */
export interface RoomSocketLike {
  data: Partial<AuthenticatedSocketData>;
  on(event: string, listener: (payload: unknown, ack?: (res: RoomAck) => void) => void): unknown;
  join(room: string): Promise<void> | void;
  leave(room: string): Promise<void> | void;
}

/** Global and per-user concurrent connection limits enforced per node instance. */
export interface ConnectionLimitConfig {
  maxTotal: number;
  maxPerUser: number;
}

/** Result returned when attempting to track a new socket connection. */
export type AcquireResult =
  { allowed: true } | { allowed: false; reason: 'global_limit' | 'user_limit' };

/** Connection tracker interface implemented by `SocketConnectionTracker`. */
export interface ConnectionTracker {
  tryAcquire(socketId: string, principalKey: string): AcquireResult;
  release(socketId: string): void;
  stats(): { total: number; uniqueUsers: number };
}

/** Minimal Redis client contract required for Socket.IO pub/sub adapter duplication. */
export interface RedisAdapterClientLike {
  duplicate(overrides?: Record<string, unknown>): RedisAdapterClientLike;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  quit(): Promise<unknown>;
}

/** Configuration passed to `attachRedisAdapter`. */
export interface AttachRedisAdapterOptions {
  io: SocketIOServer;
  redis: Redis | RedisAdapterClientLike;
  logger: Logger;
  keyPrefix?: string;
}

/** Lifecycle handle for an attached Socket.IO Redis adapter. */
export interface RedisAdapterHandle {
  readonly keyPrefix: string;
  close(): Promise<void>;
}

/** Feature plugin registered onto a Socket.IO namespace (e.g. tracking, chat, delivery). */
export interface RealtimeFeature {
  readonly name: string;
  register(socket: Socket, namespace: Namespace): void;
}

/** Socket.IO middleware signature compatible with gateway namespaces. */
export type SocketNamespaceMiddleware = (
  socket: Socket,
  next: (err?: Error) => void,
) => void | Promise<void>;

/** Declarative namespace specification mounted by `createRealtimeGateway`. */
export interface RealtimeNamespaceSpec {
  readonly path: string;
  readonly features?: readonly RealtimeFeature[];
  authMiddleware?: SocketNamespaceMiddleware;
  onConnection?: (socket: Socket, namespace: Namespace) => void;
}

/** Domain-friendly publisher port so HTTP services and workers never import `socket.io` directly. */
export interface RealtimePublisher {
  emitToUser(userId: string, event: string, payload: unknown): void;
  emitToRoom(room: string, event: string, payload: unknown): void;
  emitToAdmin(event: string, payload: unknown): void;
}

/** Configuration options for `createRealtimeGateway`. */
export interface RealtimeGatewayOptions {
  httpServer: HttpServer;
  allowedOrigins: readonly string[];
  logger: Logger;
  namespaces: readonly RealtimeNamespaceSpec[];
  redisAdapter?: { redis: Redis | RedisAdapterClientLike; keyPrefix?: string };
}

/** Running generic multi-namespace realtime gateway. */
export interface RealtimeGateway {
  readonly io: SocketIOServer;
  getNamespace(path: string): Namespace | undefined;
  publisher(namespacePath?: string): RealtimePublisher;
  close(): Promise<void>;
}

/** Backwards-compatible options for `createRealtimeServer` mounting `/rides`. */
export interface RealtimeServerOptions {
  httpServer: HttpServer;
  accessTokens: Pick<AccessTokenService, 'verify'>;
  revocations: Pick<SessionRevocations, 'isRevoked'>;
  allowedOrigins: readonly string[];
  logger: Logger;
  maxConnectionsTotal?: number;
  maxConnectionsPerUser?: number;
  /** Enables multi-instance room/event delivery via Redis pub/sub. */
  redisAdapter?: { redis: Redis; keyPrefix?: string };
  /** Domain feature plugins mounted on the primary user namespace (`/rides`). */
  features?: readonly RealtimeFeature[];
  /** Legacy per-socket connection hook called on `/rides`. */
  onConnection?: (socket: Socket) => void;
}

/** Optional admin `/admin` namespace auth verifier config for future admin live ops. */
export interface AdminNamespaceAuthDeps {
  adminTokens: Pick<AdminTokenService, 'verify'>;
  tracker: ConnectionTracker;
  allowedOrigins: readonly string[];
}

/** Backwards-compatible realtime server handle exposing `/rides` namespace and connection tracker. */
export interface RealtimeServer {
  readonly io: SocketIOServer;
  readonly ridesNamespace: Namespace;
  readonly tracker: ConnectionTracker;
  readonly publisher: RealtimePublisher;
  /** Gracefully disconnects active sockets and closes the Socket.IO server. */
  close(): Promise<void>;
}

/** Per-event rate-limiting options passed to `registerValidatedEvent`. */
export interface SocketEventRateLimit {
  limiter: RateLimiter;
  name: string;
  limit: number;
  windowSeconds: number;
}
