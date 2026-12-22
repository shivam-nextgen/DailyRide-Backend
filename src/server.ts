import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { getEnv } from './config/env.js';
import { loadDotEnv } from './config/load-env.js';
import { connectRedis, disconnectRedis, getRedis } from './config/redis.js';
import { createAccessTokenService } from './modules/auth/access-token.js';
import { RedisSessionRevocations } from './modules/auth/session-revocations.js';
import {
  createLocationIngestionService,
  createRedisLocationStore,
} from './modules/tracking/location-ingestion.service.js';
import { createTrackingAuthService } from './modules/tracking/tracking-auth.service.js';
import { createTrackingPersistenceService } from './modules/tracking/tracking-point.model.js';
import { registerDriverLocationHandler } from './realtime/location-handler.js';
import { createRealtimeServer } from './realtime/socket-server.js';
import { registerTrackingRoomHandlers } from './realtime/tracking-room-handler.js';
import { getSmsProvider } from './services/sms/index.js';
import { durationToSeconds } from './utils/duration.js';
import { getLogger } from './config/logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

/** Starts the HTTP server. Rejects if the port cannot be bound (for example EADDRINUSE). */
export function startServer(port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createApp().listen(port);
    server.once('listening', () => {
      server.off('error', reject);
      resolve(server);
    });
    server.once('error', reject);
  });
}

/** Stops accepting connections and waits for in-flight requests to finish. */
export function stopServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
    server.closeIdleConnections();
  });
}

async function main(): Promise<void> {
  loadDotEnv();
  const env = getEnv();
  const { PORT: port } = env;
  const logger = getLogger();
  // Fail before opening connections if the configured SMS gateway cannot be used.
  logger.info({ provider: getSmsProvider(env).name }, 'SMS provider ready');
  await connectDatabase(env);
  logger.info('MongoDB connected');
  await connectRedis(env);
  const server = await startServer(port);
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
    httpServer: server,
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
  logger.info({ port }, 'Server listening');

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutdown signal received');
    const timer = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    realtime
      .close()
      .then(() => stopServer(server))
      .then(() => disconnectRedis())
      .then(() => disconnectDatabase())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

// Run only when executed directly, so tests can import this module without side effects.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error('Failed to start server', err);
    process.exit(1);
  });
}
