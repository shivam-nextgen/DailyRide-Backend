import type { Server } from 'node:http';
import type { Logger } from 'pino';
import type { Env } from '@/config/env.js';
import { getRedis } from '@/config/redis.js';
import { createAccessTokenService } from '@/modules/auth/access-token.js';
import { RedisSessionRevocations } from '@/modules/auth/session-revocations.js';
import {
  createLocationIngestionService,
  createRedisLocationStore,
} from '@/modules/tracking/location-ingestion.service.js';
import { createTrackingAuthService } from '@/modules/tracking/tracking-auth.service.js';
import { createTrackingPersistenceService } from '@/modules/tracking/tracking-point.model.js';
import { registerDriverLocationHandler } from '@/realtime/location-handler.js';
import { createRealtimeServer, type RealtimeServer } from '@/realtime/socket-server.js';
import { registerTrackingRoomHandlers } from '@/realtime/tracking-room-handler.js';
import { durationToSeconds } from '@/utils/duration.js';

/** Wires Socket.IO realtime tracking, auth, and Redis location ingestion onto the HTTP server. */
export function startRealtimeTracking(input: {
  httpServer: Server;
  env: Env;
  logger: Logger;
}): RealtimeServer {
  const { httpServer, env, logger } = input;
  const hotLocationStore = createRedisLocationStore(() => getRedis());
  const trackingPersistence = createTrackingPersistenceService();
  const trackingAuth = createTrackingAuthService({ hotStore: hotLocationStore });
  const locationIngestion = createLocationIngestionService({
    hotStore: hotLocationStore,
    onSample: (location, driverId) => {
      void trackingPersistence.recordSample(location, driverId).catch((err: unknown) => {
        logger.warn({ err, rideId: location.rideId }, 'Failed to persist sampled GPS point');
      });
    },
  });

  const realtime = createRealtimeServer({
    httpServer,
    accessTokens: createAccessTokenService({
      secret: env.JWT_ACCESS_SECRET,
      ttlSeconds: durationToSeconds(env.JWT_ACCESS_TTL),
    }),
    revocations: new RedisSessionRevocations(() => getRedis()),
    allowedOrigins: env.CORS_ALLOWED_ORIGINS,
    redisAdapter: { redis: getRedis() },
    logger,
    onConnection: (socket) => {
      registerTrackingRoomHandlers(socket, trackingAuth);
      registerDriverLocationHandler(socket, realtime.ridesNamespace, locationIngestion);
    },
  });
  return realtime;
}
