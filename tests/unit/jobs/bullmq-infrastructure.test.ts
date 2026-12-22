import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import type { JobsOptions } from 'bullmq';
import pino from 'pino';
import {
  ALL_QUEUE_NAMES,
  buildIdempotentJobId,
  closeBullMQConnection,
  createBullMQRedisConnection,
  createQueueRegistry,
  createWorkerManager,
  DEFAULT_JOB_OPTIONS,
  isKnownQueueName,
  isTerminalJobFailure,
  MAX_FAILED_REASON_LENGTH,
  QUEUE_NAMES,
  truncateFailedReason,
  unrecoverableJobError,
  type DeadLetterPayload,
  type JobSnapshot,
  type QueueLike,
  type WorkerLike,
} from '../../../src/jobs/index.js';

function createMemoryLogger() {
  const entries: Record<string, unknown>[] = [];
  const stream = {
    write(chunk: string) {
      entries.push(JSON.parse(chunk) as Record<string, unknown>);
    },
  };
  return {
    logger: pino({ level: 'debug' }, stream),
    entries,
  };
}

class FakeWorker extends EventEmitter implements WorkerLike {
  readonly close = jest.fn(() => Promise.resolve());
  constructor(
    public readonly name: string,
    public readonly runProcessor: (job: JobSnapshot) => Promise<unknown>,
    public readonly concurrency: number,
  ) {
    super();
  }
}

describe('BullMQ Redis connection & job ID idempotency (G06)', () => {
  it('configures dedicated lazy connection with maxRetriesPerRequest=null and offline queue enabled', async () => {
    const conn = createBullMQRedisConnection('redis://127.0.0.1:6379', {
      connectionName: 'dailyride-test-worker',
    });
    expect(conn.options.lazyConnect).toBe(true);
    expect(conn.options.maxRetriesPerRequest).toBeNull();
    expect(conn.options.enableOfflineQueue).toBe(true);
    expect(conn.options.connectionName).toBe('dailyride-test-worker');
    expect(typeof conn.options.retryStrategy).toBe('function');

    conn.disconnect();
    await closeBullMQConnection(conn);
  });

  it('produces deterministic, colon-free job IDs and hashes unsafe/long keys without collisions', () => {
    expect(buildIdempotentJobId('booking-expiry', 'booking-123')).toBe(
      'booking-expiry__booking-123',
    );
    const a = buildIdempotentJobId('dead-letter', 'booking-expiry:job:1');
    const b = buildIdempotentJobId('dead-letter', 'booking-expiry:job:2');
    expect(a).not.toContain(':');
    expect(a).not.toBe(b);
    expect(a).toBe(buildIdempotentJobId('dead-letter', 'booking-expiry:job:1'));

    const longA = buildIdempotentJobId('outbox-dispatch', `evt-${'a'.repeat(200)}`);
    const longB = buildIdempotentJobId('outbox-dispatch', `evt-${'b'.repeat(200)}`);
    expect(longA).not.toBe(longB);
    expect(longA.length).toBeLessThanOrEqual(120);

    expect(() => buildIdempotentJobId('', 'key')).toThrow(RangeError);
    expect(() => buildIdempotentJobId('queue', '   ')).toThrow(RangeError);
  });

  it('exposes bounded retention and exponential backoff defaults', () => {
    expect(DEFAULT_JOB_OPTIONS.attempts).toBe(5);
    expect(DEFAULT_JOB_OPTIONS.backoff).toEqual({ type: 'exponential', delay: 1_000 });
    expect(DEFAULT_JOB_OPTIONS.removeOnComplete).toEqual({ age: 24 * 3600, count: 1_000 });
    expect(DEFAULT_JOB_OPTIONS.removeOnFail).toEqual({ age: 7 * 24 * 3600, count: 5_000 });
    expect(isKnownQueueName(QUEUE_NAMES.BOOKING_EXPIRY)).toBe(true);
    expect(isKnownQueueName('unknown-queue')).toBe(false);
    expect(truncateFailedReason('x'.repeat(MAX_FAILED_REASON_LENGTH + 200))).toHaveLength(
      MAX_FAILED_REASON_LENGTH,
    );
  });
});

describe('QueueRegistry (G06)', () => {
  function setupRegistry() {
    const added: { queue: string; name: string; data: unknown; opts?: JobsOptions | undefined }[] =
      [];
    const createdQueues: { name: string; close: jest.Mock }[] = [];

    const registry = createQueueRegistry({
      connection: { host: '127.0.0.1', port: 6379 },
      queueFactory: (name) => {
        const close = jest.fn(() => Promise.resolve());
        createdQueues.push({ name, close });
        const q: QueueLike = {
          name,
          add: (jobName, data, opts) => {
            added.push({ queue: name, name: jobName, data, opts });
            return Promise.resolve({ id: opts?.jobId ?? 'generated-1' });
          },
          close,
        };
        return q;
      },
    });
    return { registry, added, createdQueues };
  }

  it('registers known queues, prevents duplicates, and closes idempotently', async () => {
    const { registry, createdQueues } = setupRegistry();
    registry.registerAll();
    expect(registry.listQueueNames()).toEqual([...ALL_QUEUE_NAMES]);
    expect(() => registry.register(QUEUE_NAMES.BOOKING_EXPIRY)).toThrow(/already registered/);

    await registry.close();
    await registry.close();
    for (const q of createdQueues) {
      expect(q.close).toHaveBeenCalledTimes(1);
    }
    expect(() => registry.register(QUEUE_NAMES.BOOKING_EXPIRY)).toThrow(/already closed/);
  });

  it('enqueues idempotent jobs and routes sanitized dead letters deterministically', async () => {
    const { registry, added } = setupRegistry();
    registry.register(QUEUE_NAMES.BOOKING_SETTLEMENT);
    registry.register(QUEUE_NAMES.DEAD_LETTER);

    const res = await registry.enqueue(
      QUEUE_NAMES.BOOKING_SETTLEMENT,
      'settle-booking',
      { bookingId: 'b1' },
      { idempotencyKey: 'settle:b1', delayMs: 2500, attempts: 4, backoffDelayMs: 500 },
    );

    expect(res.jobId).not.toContain(':');
    expect(added[0]?.opts).toMatchObject({
      jobId: res.jobId,
      delay: 2500,
      attempts: 4,
      backoff: { type: 'exponential', delay: 500 },
    });

    const dlq = await registry.enqueueDeadLetter({
      sourceQueue: QUEUE_NAMES.BOOKING_SETTLEMENT,
      originalJobId: 'job-9',
      jobName: 'settle-booking',
      failedReason: 'e'.repeat(1_500),
      attemptsMade: 4,
      maxAttempts: 4,
      failedAt: '2026-12-22T10:00:00.000Z',
    });

    expect(dlq.queueName).toBe(QUEUE_NAMES.DEAD_LETTER);
    const dlqPayload = added[1]?.data as DeadLetterPayload;
    expect(dlqPayload.failedReason).toHaveLength(MAX_FAILED_REASON_LENGTH);
    expect(added[1]?.opts?.attempts).toBe(1);
    expect(added[1]?.opts?.jobId).toBe(
      buildIdempotentJobId(QUEUE_NAMES.DEAD_LETTER, `${QUEUE_NAMES.BOOKING_SETTLEMENT}:job-9`),
    );

    await registry.close();
  });
});

describe('WorkerManager lifecycle, retries & DLQ (G06)', () => {
  it('logs timing without leaking raw payload data, rejects duplicate workers, and closes cleanly', async () => {
    const { logger, entries } = createMemoryLogger();
    const workers: FakeWorker[] = [];
    const manager = createWorkerManager({
      connection: { host: '127.0.0.1', port: 6379 },
      logger,
      deadLetterSink: () => Promise.resolve(),
      workerFactory: (queueName, processor, opts) => {
        const w = new FakeWorker(queueName, processor, opts.concurrency);
        workers.push(w);
        return w;
      },
    });

    manager.register<{ phone: string; token: string; correlationId: string }, string>({
      queueName: QUEUE_NAMES.NOTIFICATIONS,
      concurrency: 3,
      processor: () => Promise.resolve('sent'),
    });
    expect(() =>
      manager.register({
        queueName: QUEUE_NAMES.NOTIFICATIONS,
        processor: () => Promise.resolve('dup'),
      }),
    ).toThrow(/already registered/);

    const fakeWorker = workers[0]!;
    expect(fakeWorker.concurrency).toBe(3);

    const out = await fakeWorker.runProcessor({
      id: 'notif-1',
      name: 'otp-alert',
      data: { phone: '+919999999999', token: 'super-secret-token', correlationId: 'req-42' },
      attemptsMade: 1,
      opts: { attempts: 5 },
    });
    expect(out).toBe('sent');

    const serialized = JSON.stringify(entries);
    expect(serialized).toContain('req-42');
    expect(serialized).not.toContain('+919999999999');
    expect(serialized).not.toContain('super-secret-token');

    await manager.close();
    await manager.close();
    expect(fakeWorker.close).toHaveBeenCalledTimes(1);
  });

  it('forwards only terminal or unrecoverable failures to DLQ and survives DLQ sink errors', async () => {
    const { logger, entries } = createMemoryLogger();
    const dlqPayloads: DeadLetterPayload[] = [];
    let workerInstance: FakeWorker | undefined;
    let shouldFailDlq = false;

    const manager = createWorkerManager({
      connection: { host: '127.0.0.1', port: 6379 },
      logger,
      clock: () => new Date('2026-12-22T10:15:00.000Z'),
      deadLetterSink: (payload) => {
        if (shouldFailDlq) return Promise.reject(new Error('DLQ unavailable'));
        dlqPayloads.push(payload);
        return Promise.resolve();
      },
      workerFactory: (queueName, processor, opts) => {
        workerInstance = new FakeWorker(queueName, processor, opts.concurrency);
        return workerInstance;
      },
    });

    manager.register({
      queueName: QUEUE_NAMES.OUTBOX_DISPATCH,
      processor: () => Promise.resolve(),
    });

    // Retryable failure -> NOT sent to DLQ.
    expect(isTerminalJobFailure(1, 5, new Error('temporary timeout'))).toBe(false);
    workerInstance!.emit(
      'failed',
      { id: 'job-1', name: 'dispatch', data: {}, attemptsMade: 2, opts: { attempts: 5 } },
      new Error('temporary timeout'),
    );
    await Promise.resolve();
    expect(dlqPayloads).toHaveLength(0);

    // Exhausted retries -> sent to DLQ.
    workerInstance!.emit(
      'failed',
      {
        id: 'job-2',
        name: 'dispatch',
        data: { correlationId: 'corr-2' },
        attemptsMade: 5,
        opts: { attempts: 5 },
      },
      new Error('permanent network error'),
    );
    await Promise.resolve();
    expect(dlqPayloads).toEqual([
      {
        sourceQueue: QUEUE_NAMES.OUTBOX_DISPATCH,
        originalJobId: 'job-2',
        jobName: 'dispatch',
        failedReason: 'permanent network error',
        attemptsMade: 5,
        maxAttempts: 5,
        failedAt: '2026-12-22T10:15:00.000Z',
        correlationId: 'corr-2',
      },
    ]);

    // UnrecoverableError -> sent straight to DLQ even on attempt 1.
    workerInstance!.emit(
      'failed',
      { id: 'job-3', name: 'dispatch', data: {}, attemptsMade: 1, opts: { attempts: 5 } },
      unrecoverableJobError('invalid event schema'),
    );
    await Promise.resolve();
    expect(dlqPayloads).toHaveLength(2);
    expect(dlqPayloads[1]?.originalJobId).toBe('job-3');

    // DLQ sink error is logged and swallowed cleanly.
    shouldFailDlq = true;
    workerInstance!.emit(
      'failed',
      { id: 'job-4', name: 'dispatch', data: {}, attemptsMade: 5, opts: { attempts: 5 } },
      new Error('boom'),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(entries.some((e) => e.msg === 'Failed to enqueue job to dead-letter queue')).toBe(true);

    // Worker error listener prevents unhandled EventEmitter crashes.
    workerInstance!.emit('error', new Error('redis glitch'));
    expect(entries.some((e) => e.msg === 'BullMQ worker error')).toBe(true);

    await manager.close();
  });
});
