import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import type { Request, Response } from 'express';
import pino from 'pino';
import { createRouteLimit } from '../../../src/middlewares/rate-limit.js';
import {
  createQueueRegistry,
  createWorkerManager,
  QUEUE_NAMES,
  type QueueLike,
  type WorkerLike,
} from '../../../src/jobs/index.js';
import {
  createFakePushProvider,
  NotificationProviderError,
  withNotificationResilience,
} from '../../../src/modules/notifications/index.js';

describe('Failure-injection & resilience (I06)', () => {
  it('fails closed with 503 + Retry-After when Redis rate-limit store is unavailable', async () => {
    const middleware = createRouteLimit(
      {
        consume: () => Promise.reject(new Error('ECONNRESET redis down')),
      },
      { name: 'otp-send', limit: 5, windowSeconds: 60 },
    );

    let capturedErr: unknown;
    await middleware(
      { ip: '203.0.113.10' } as unknown as Request,
      {} as Response,
      (err?: unknown) => {
        capturedErr = err;
      },
    );

    expect(capturedErr).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      statusCode: 503,
      retryAfterSeconds: 5,
    });
  });

  it('aborts hung provider calls on timeout and recovers on subsequent retry', async () => {
    let attempt = 0;
    const sleep = jest.fn(() => Promise.resolve());
    const provider = withNotificationResilience(
      createFakePushProvider({
        onSend: (_msg, opts) => {
          attempt += 1;
          if (attempt === 1) {
            return new Promise<void>((_resolve, reject) => {
              opts?.signal?.addEventListener('abort', () =>
                reject(new NotificationProviderError('TIMEOUT', 'aborted')),
              );
            });
          }
          return Promise.resolve();
        },
      }),
      { maxAttempts: 2, timeoutMs: 25, baseDelayMs: 5, maxDelayMs: 10 },
      { sleep, random: () => 0 },
    );

    const res = await provider.send({
      channel: 'push',
      recipient: 'tok-1',
      title: 'Ride alert',
      body: 'Driver arriving',
      idempotencyKey: 'fi-timeout-1',
    });

    expect(attempt).toBe(2);
    expect(res.attempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('survives Redis worker glitches, DLQ outages, and performs idempotent graceful shutdown', async () => {
    const queueClose = jest.fn(() => Promise.resolve());
    const registry = createQueueRegistry({
      connection: { host: '127.0.0.1', port: 6379 },
      queueFactory: (name): QueueLike => ({
        name,
        add: () => Promise.resolve({ id: 'j-1' }),
        close: queueClose,
      }),
    });
    registry.register(QUEUE_NAMES.OUTBOX_DISPATCH);

    class FakeWorker extends EventEmitter implements WorkerLike {
      readonly close = jest.fn(() => Promise.resolve());
      constructor(public readonly name: string) {
        super();
      }
    }
    let worker: FakeWorker | undefined;
    const manager = createWorkerManager({
      connection: { host: '127.0.0.1', port: 6379 },
      logger: pino({ level: 'silent' }),
      deadLetterSink: () => Promise.reject(new Error('Redis DLQ unreachable')),
      workerFactory: (queueName) => {
        worker = new FakeWorker(queueName);
        return worker;
      },
    });
    manager.register({
      queueName: QUEUE_NAMES.OUTBOX_DISPATCH,
      processor: () => Promise.resolve(),
    });

    // Simulate Redis drop + terminal failure while DLQ itself is down.
    worker!.emit('error', new Error('READONLY You can not write against a read only replica'));
    worker!.emit(
      'failed',
      { id: 'job-x', name: 'dispatch', data: {}, attemptsMade: 5, opts: { attempts: 5 } },
      new Error('Mongo primary stepped down'),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Simulate SIGTERM termination called twice.
    await Promise.all([manager.close(), manager.close()]);
    await Promise.all([registry.close(), registry.close()]);

    expect(worker!.close).toHaveBeenCalledTimes(1);
    expect(queueClose).toHaveBeenCalledTimes(1);
  });
});
