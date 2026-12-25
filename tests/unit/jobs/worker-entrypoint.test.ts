import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import pino from 'pino';
import { createWorkerManager, QUEUE_NAMES, type WorkerLike } from '../../../src/jobs/index.js';
import { registerCoreWorkers } from '../../../src/worker.js';

describe('BullMQ worker runtime registration', () => {
  it('registers all 7 core background queue workers cleanly', async () => {
    class FakeWorker extends EventEmitter implements WorkerLike {
      readonly close = jest.fn(() => Promise.resolve());
      constructor(public readonly name: string) {
        super();
      }
    }
    const created: string[] = [];
    const manager = createWorkerManager({
      connection: { host: '127.0.0.1', port: 6379 },
      logger: pino({ level: 'silent' }),
      deadLetterSink: () => Promise.resolve(),
      workerFactory: (queueName) => {
        created.push(queueName);
        return new FakeWorker(queueName);
      },
    });

    registerCoreWorkers(manager, {
      expirePendingBookings: () => Promise.resolve({ expiredCount: 0 }),
      releaseExpiredHolds: () => Promise.resolve({ releasedCount: 0 }),
      settleCompletedBooking: () => Promise.resolve({ outcome: 'settled' }),
      dispatchOutboxBatch: () => Promise.resolve({ dispatched: 0 }),
      dispatchNotification: () => Promise.resolve({ deliveredCount: 0 }),
      generateRecurringRides: () => Promise.resolve({ processed: 0 }),
      processOcrDocument: () => Promise.resolve({ processed: true }),
    });

    expect(created).toEqual([
      QUEUE_NAMES.BOOKING_EXPIRY,
      QUEUE_NAMES.WALLET_HOLD_EXPIRY,
      QUEUE_NAMES.BOOKING_SETTLEMENT,
      QUEUE_NAMES.OUTBOX_DISPATCH,
      QUEUE_NAMES.NOTIFICATIONS,
      QUEUE_NAMES.RECURRING_RIDES,
      QUEUE_NAMES.OCR_PROCESSING,
    ]);

    await manager.close();
  });
});
