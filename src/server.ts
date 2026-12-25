import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from '@/app.js';
import { startRealtimeTracking } from '@/bootstrap/realtime.js';
import {
  connectDatabase,
  connectRedis,
  disconnectDatabase,
  disconnectRedis,
  getEnv,
  getLogger,
  loadDotEnv,
} from '@/config/index.js';
import { getSmsProvider } from '@/services/sms/index.js';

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
  const realtime = startRealtimeTracking({ httpServer: server, env, logger });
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
