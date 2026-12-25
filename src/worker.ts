import { fileURLToPath } from 'node:url';
import {
  buildDefaultWorkerHandlers,
  registerCoreWorkers,
  type CoreWorkerHandlers,
} from '@/bootstrap/workers.js';
import {
  connectDatabase,
  disconnectDatabase,
  getEnv,
  getLogger,
  loadDotEnv,
} from '@/config/index.js';
import {
  closeBullMQConnection,
  createBullMQRedisConnection,
  createQueueRegistry,
  createWorkerManager,
  type QueueRegistry,
  type WorkerManager,
} from '@/jobs/index.js';

export { registerCoreWorkers, type CoreWorkerHandlers };

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  loadDotEnv();
  const env = getEnv();
  const logger = getLogger();

  await connectDatabase(env);
  logger.info('Worker MongoDB connected');

  const queueConn = createBullMQRedisConnection(env.REDIS_URL, {
    connectionName: 'dailyride-worker-queues',
    logger,
  });
  const workerConn = createBullMQRedisConnection(env.REDIS_URL, {
    connectionName: 'dailyride-worker-consumers',
    logger,
  });
  await queueConn.connect();
  await workerConn.connect();

  const registry: QueueRegistry = createQueueRegistry({ connection: queueConn });
  registry.registerAll();

  const workers: WorkerManager = createWorkerManager({
    connection: workerConn,
    logger,
    deadLetterSink: (payload) => registry.enqueueDeadLetter(payload),
  });

  registerCoreWorkers(workers, buildDefaultWorkerHandlers(logger));
  logger.info({ queues: workers.listWorkerQueues() }, 'BullMQ workers started');

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Worker shutdown signal received');
    const timer = setTimeout(() => {
      logger.error('Worker graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    workers
      .close()
      .then(() => registry.close())
      .then(() => closeBullMQConnection(workerConn))
      .then(() => closeBullMQConnection(queueConn))
      .then(() => disconnectDatabase())
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'Error during worker shutdown');
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error('Failed to start worker process', err);
    process.exit(1);
  });
}
