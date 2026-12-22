import pino from 'pino';
import {
  closeBullMQConnection,
  createBullMQRedisConnection,
  createQueueRegistry,
  createWorkerManager,
  QUEUE_NAMES,
  unrecoverableJobError,
  type DeadLetterPayload,
} from '../../src/jobs/index.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const RUN_REDIS_TESTS = process.env.RUN_REDIS_INTEGRATION === 'true';

const describeWithRedis = RUN_REDIS_TESTS ? describe : describe.skip;

describeWithRedis('BullMQ live Redis integration (G06)', () => {
  it('processes an idempotent job once and forwards unrecoverable failures to dead-letter queue', async () => {
    const queueConn = createBullMQRedisConnection(REDIS_URL, { connectionName: 'test-q' });
    const workerConn = createBullMQRedisConnection(REDIS_URL, { connectionName: 'test-w' });
    await queueConn.connect();
    await workerConn.connect();

    const prefix = `dailyride-it-${String(Date.now())}`;
    const registry = createQueueRegistry({ connection: queueConn, prefix });
    registry.register(QUEUE_NAMES.BOOKING_EXPIRY);
    registry.register(QUEUE_NAMES.DEAD_LETTER);

    const processed: string[] = [];
    const dlqItems: DeadLetterPayload[] = [];

    const workers = createWorkerManager({
      connection: workerConn,
      prefix,
      logger: pino({ level: 'silent' }),
      deadLetterSink: async (payload) => {
        dlqItems.push(payload);
        await registry.enqueueDeadLetter(payload);
      },
    });

    workers.register<{ bookingId: string; fail?: boolean }, string>({
      queueName: QUEUE_NAMES.BOOKING_EXPIRY,
      concurrency: 2,
      processor: (data) => {
        if (data.fail) {
          return Promise.reject(unrecoverableJobError('invalid booking state'));
        }
        processed.push(data.bookingId);
        return Promise.resolve('ok');
      },
    });

    // Duplicate idempotencyKey collapses to one job execution.
    await registry.enqueue(
      QUEUE_NAMES.BOOKING_EXPIRY,
      'expire',
      { bookingId: 'b-101' },
      { idempotencyKey: 'b-101' },
    );
    await registry.enqueue(
      QUEUE_NAMES.BOOKING_EXPIRY,
      'expire',
      { bookingId: 'b-101' },
      { idempotencyKey: 'b-101' },
    );
    await registry.enqueue(
      QUEUE_NAMES.BOOKING_EXPIRY,
      'expire',
      { bookingId: 'b-bad', fail: true },
      { idempotencyKey: 'b-bad' },
    );

    const deadline = Date.now() + 5_000;
    while ((processed.length < 1 || dlqItems.length < 1) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(processed).toEqual(['b-101']);
    expect(dlqItems[0]?.sourceQueue).toBe(QUEUE_NAMES.BOOKING_EXPIRY);

    await workers.close();
    await registry.close();
    await closeBullMQConnection(workerConn);
    await closeBullMQConnection(queueConn);
  });
});
