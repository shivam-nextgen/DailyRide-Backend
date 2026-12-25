import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { getEnv } from './config/env.js';
import { loadDotEnv } from './config/load-env.js';
import { getLogger } from './config/logger.js';
import {
  closeBullMQConnection,
  createBullMQRedisConnection,
  createQueueRegistry,
  createWorkerManager,
  QUEUE_NAMES,
  unrecoverableJobError,
  type QueueRegistry,
  type WorkerManager,
} from './jobs/index.js';
import { createBookingApprovalService } from './modules/bookings/booking-approval.service.js';
import { createSettlementService } from './modules/bookings/settlement.service.js';
import { createCapacityService } from './modules/capacity/capacity.service.js';
import {
  createFakeEmailProvider,
  createFakePushProvider,
  createFakeSmsNotificationProvider,
  createNotificationDispatcher,
  NotificationPreferenceModel,
  type DispatchNotificationInput,
} from './modules/notifications/index.js';
import { OutboxEventModel } from './modules/payments/outbox-event.model.js';
import { createWalletHoldService } from './modules/wallet/wallet-hold.service.js';
import { createWalletService } from './modules/wallet/wallet.service.js';
import { evaluateOcrResult, MockOcrProvider, type OcrDocumentKind } from './services/ocr/index.js';
import { DocumentTypeModel, DriverDocumentModel } from './modules/driver/document.model.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;
const OUTBOX_BATCH_SIZE = 100;

export interface CoreWorkerHandlers {
  expirePendingBookings(options?: { maxBatchSize?: number }): Promise<unknown>;
  releaseExpiredHolds(input?: { maxBatchSize?: number }): Promise<unknown>;
  settleCompletedBooking(input: { bookingId: string }): Promise<unknown>;
  dispatchOutboxBatch(): Promise<{ dispatched: number }>;
  dispatchNotification(input: DispatchNotificationInput): Promise<unknown>;
  generateRecurringRides(): Promise<{ processed: number }>;
  processOcrDocument(input: { documentId: string }): Promise<unknown>;
}

/**
 * Registers all core BullMQ queue workers onto a `WorkerManager`.
 * Separated from `main()` so tests can verify registration without opening Redis or MongoDB sockets.
 */
export function registerCoreWorkers(workers: WorkerManager, handlers: CoreWorkerHandlers): void {
  workers.register<{ maxBatchSize?: number }, unknown>({
    queueName: QUEUE_NAMES.BOOKING_EXPIRY,
    concurrency: 1,
    processor: (data) => handlers.expirePendingBookings(data),
  });

  workers.register<{ maxBatchSize?: number }, unknown>({
    queueName: QUEUE_NAMES.WALLET_HOLD_EXPIRY,
    concurrency: 1,
    processor: (data) => handlers.releaseExpiredHolds(data),
  });

  workers.register<{ bookingId?: string }, unknown>({
    queueName: QUEUE_NAMES.BOOKING_SETTLEMENT,
    concurrency: 5,
    processor: (data) => {
      if (!data.bookingId) {
        return Promise.reject(unrecoverableJobError('Missing bookingId for settlement job'));
      }
      return handlers.settleCompletedBooking({ bookingId: data.bookingId });
    },
  });

  workers.register<Record<string, unknown>, { dispatched: number }>({
    queueName: QUEUE_NAMES.OUTBOX_DISPATCH,
    concurrency: 2,
    processor: () => handlers.dispatchOutboxBatch(),
  });

  workers.register<DispatchNotificationInput, unknown>({
    queueName: QUEUE_NAMES.NOTIFICATIONS,
    concurrency: 10,
    processor: (data) => {
      if (!data.userId || !data.templateId) {
        return Promise.reject(unrecoverableJobError('Invalid notification job payload'));
      }
      return handlers.dispatchNotification(data);
    },
  });

  workers.register<Record<string, unknown>, { processed: number }>({
    queueName: QUEUE_NAMES.RECURRING_RIDES,
    concurrency: 1,
    processor: () => handlers.generateRecurringRides(),
  });

  workers.register<{ documentId?: string }, unknown>({
    queueName: QUEUE_NAMES.OCR_PROCESSING,
    concurrency: 2,
    processor: (data) => {
      if (!data.documentId) {
        return Promise.reject(unrecoverableJobError('Missing documentId for OCR job'));
      }
      return handlers.processOcrDocument({ documentId: data.documentId });
    },
  });
}

function buildDefaultHandlers(logger: Logger): CoreWorkerHandlers {
  const capacity = createCapacityService();
  const wallet = createWalletService();
  const walletHolds = createWalletHoldService({ wallet });
  const approvals = createBookingApprovalService({ capacity, walletHolds });
  const settlement = createSettlementService({ wallet, walletHolds });
  const notifications = createNotificationDispatcher({
    // Replace with live FCM/DLT-SMS/Email adapters before production launch.
    providers: {
      push: createFakePushProvider(),
      sms: createFakeSmsNotificationProvider(),
      email: createFakeEmailProvider(),
    },
    loadPreferences: async (userId) => {
      const pref = await NotificationPreferenceModel.findOne({ userId }).lean().exec();
      return pref
        ? { channels: pref.channels, categories: pref.categories, quietHours: pref.quietHours }
        : null;
    },
    logger,
  });

  return {
    expirePendingBookings: (opts) => approvals.expirePendingBookings(opts),
    releaseExpiredHolds: (opts) => walletHolds.releaseExpiredHolds(opts),
    settleCompletedBooking: (input) => settlement.settleCompletedBooking(input),
    dispatchNotification: async (input) => {
      const report = await notifications.dispatch(input);
      if (report.hasRetryableFailure) {
        throw new Error(`Retryable notification failure for template "${input.templateId}"`);
      }
      return report;
    },
    dispatchOutboxBatch: async () => {
      const pending = await OutboxEventModel.find({ status: 'pending' })
        .sort({ createdAt: 1 })
        .limit(OUTBOX_BATCH_SIZE)
        .lean()
        .exec();
      let dispatched = 0;
      for (const evt of pending) {
        await OutboxEventModel.updateOne(
          { _id: evt._id, status: 'pending' },
          { $set: { status: 'published', publishedAt: new Date() }, $inc: { attempts: 1 } },
        ).exec();
        dispatched += 1;
      }
      return { dispatched };
    },
    generateRecurringRides: () => Promise.resolve({ processed: 0 }),
    processOcrDocument: async ({ documentId }) => {
      const doc = await DriverDocumentModel.findById(documentId).exec();
      if (!doc) return { skipped: true, reason: 'not_found' };
      const type = await DocumentTypeModel.findById(doc.documentTypeId)
        .select('code')
        .lean()
        .exec();
      const kind = (type?.code ?? 'OTHER') as OcrDocumentKind;
      await DriverDocumentModel.updateOne(
        { _id: doc._id },
        { $set: { ocrStatus: 'processing' } },
      ).exec();
      try {
        // Live OCR provider is not configured; MockOcrProvider routes docs to manual admin review.
        const provider = new MockOcrProvider();
        const result = await provider.extract({
          documentKind: kind,
          contentType: doc.fileFront.contentType,
          bytes: Buffer.alloc(0),
        });
        const evaluation = evaluateOcrResult({ result, documentKind: kind });
        await DriverDocumentModel.updateOne(
          { _id: doc._id },
          {
            $set: {
              ocrStatus: evaluation.needsManualReview ? 'mismatch' : 'completed',
              ocrProvider: result.provider,
              ocrConfidence: result.confidence,
              ocrExtracted: evaluation.sanitizedFields,
              ocrMismatchFlags: evaluation.mismatchFlags,
              ocrProcessedAt: new Date(),
            },
            $unset: { ocrErrorCode: 1 },
          },
        ).exec();
        return {
          documentId,
          provider: result.provider,
          needsManualReview: evaluation.needsManualReview,
          mismatchFlags: evaluation.mismatchFlags,
        };
      } catch (error) {
        await DriverDocumentModel.updateOne(
          { _id: doc._id },
          { $set: { ocrStatus: 'failed', ocrErrorCode: 'OCR_PROVIDER_ERROR' } },
        ).exec();
        throw error;
      }
    },
  };
}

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

  registerCoreWorkers(workers, buildDefaultHandlers(logger));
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
