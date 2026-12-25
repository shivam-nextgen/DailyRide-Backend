export { SocketConnectionTracker } from './core/connection-tracker.js';
export { getSocketAuth, registerValidatedEvent } from './core/event-adapter.helper.js';
export {
  ADAPTER_CLIENT_OVERRIDES,
  attachRedisAdapter,
  DEFAULT_REALTIME_ADAPTER_KEY,
} from './core/redis-adapter.js';
export {
  ADMIN_NAMESPACE,
  ADMIN_ROOM,
  chatRoom,
  deliveryRoom,
  extractHandshakeToken,
  isSocketOriginAllowed,
  RIDES_NAMESPACE,
  rideRoom,
  userRoom,
} from './core/rooms.js';
export {
  createAdminSocketAuthMiddleware,
  createSocketAuthMiddleware,
} from './core/socket-auth.middleware.js';
export {
  createTrackingFeature,
  registerDriverLocationHandler,
  registerTrackingRoomHandlers,
} from './features/tracking.feature.js';
export {
  createRealtimeGateway,
  createRealtimeServer,
  DEFAULT_MAX_CONNECTIONS_PER_USER,
  DEFAULT_MAX_HTTP_BUFFER_BYTES,
  DEFAULT_MAX_SOCKET_CONNECTIONS,
} from './gateway/realtime-gateway.js';
export type {
  AcquireResult,
  AdminAuthenticatedSocketData,
  AdminNamespaceAuthDeps,
  AttachRedisAdapterOptions,
  AuthenticatedSocketData,
  ConnectionLimitConfig,
  ConnectionTracker,
  LocationAck,
  RealtimeFeature,
  RealtimeGateway,
  RealtimeGatewayOptions,
  RealtimeNamespaceSpec,
  RealtimePublisher,
  RealtimeServer,
  RealtimeServerOptions,
  RedisAdapterClientLike,
  RedisAdapterHandle,
  RoomAck,
  RoomSocketLike,
  SocketAck,
  SocketEventRateLimit,
  SocketHandshakeLike,
  SocketNamespaceMiddleware,
} from './interfaces/realtime.interface.js';
export {
  createNamespacePublisher,
  createNoopRealtimePublisher,
} from './publishers/realtime-publisher.js';
export {
  rideRoomPayloadSchema,
  type RideRoomPayload,
} from './validations/tracking-room.validation.js';
