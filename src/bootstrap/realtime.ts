import type { Server } from 'node:http';
import type { Logger } from 'pino';
import type { Env } from '@/config/env.js';
import { getRedis } from '@/config/redis.js';
import { createAccessTokenService, RedisSessionRevocations } from '@/modules/auth/index.js';
import {
  createLocationIngestionService,
  createRedisLocationStore,
  createTrackingAuthService,
  createTrackingPersistenceService,
} from '@/modules/tracking/index.js';
import {
  createRealtimeServer,
  createTrackingFeature,
  type RealtimeServer,
} from '@/realtime/index.js';
import { durationToSeconds } from '@/utils/duration.js';

/** Wires the Socket.IO realtime server, auth, Redis adapter, and registered domain features. */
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

  return createRealtimeServer({
    httpServer,
    accessTokens: createAccessTokenService({
      secret: env.JWT_ACCESS_SECRET,
      ttlSeconds: durationToSeconds(env.JWT_ACCESS_TTL),
    }),
    revocations: new RedisSessionRevocations(() => getRedis()),
    allowedOrigins: env.CORS_ALLOWED_ORIGINS,
    redisAdapter: { redis: getRedis() },
    logger,
    features: [createTrackingFeature({ trackingAuth, locationIngestion })],
  });
}
