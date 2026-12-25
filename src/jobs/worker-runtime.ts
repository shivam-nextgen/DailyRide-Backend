import { UnrecoverableError, Worker, type ConnectionOptions, type Job } from 'bullmq';
import type { Logger } from 'pino';
import {
  DEFAULT_MAX_JOB_ATTEMPTS,
  DEFAULT_QUEUE_PREFIX,
  truncateFailedReason,
  type DeadLetterPayload,
  type QueueName,
} from './queues.js';

export const DEFAULT_WORKER_CONCURRENCY = 5;
export const DEFAULT_LOCK_DURATION_MS = 30_000;
export const DEFAULT_STALLED_INTERVAL_MS = 30_000;
export const DEFAULT_MAX_STALLED_COUNT = 2;

/** Minimal job state passed to worker failure listeners and processors. */
export interface JobSnapshot<TData = unknown> {
  id?: string | undefined;
  name: string;
  data: TData;
  attemptsMade: number;
  opts: { attempts?: number | undefined };
}

/** Structured execution metadata provided to every BullMQ job processor. */
export interface ProcessorContext {
  jobId: string;
  jobName: string;
  queueName: QueueName;
  attemptsMade: number;
  maxAttempts: number;
  correlationId?: string | undefined;
}

/** Minimal BullMQ worker interface enabling Redis-free unit testing. */
export interface WorkerLike {
  readonly name: string;
  on(event: 'failed', listener: (job: JobSnapshot | undefined, err: Error) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  close(): Promise<void>;
}

/** Queue consumer registration entry passed to `WorkerManager.register`. */
export interface WorkerDefinition<TData = unknown, TResult = unknown> {
  queueName: QueueName;
  concurrency?: number;
  /** Overrides default max attempts when checking terminal failure for DLQ routing. */
  maxAttempts?: number;
  processor: (data: TData, context: ProcessorContext) => Promise<TResult>;
}

/** Async sink receiving terminal failure summaries for dead-letter persistence. */
export type DeadLetterSink = (payload: DeadLetterPayload) => Promise<unknown>;

/** Configuration accepted by `createWorkerManager`. */
export interface WorkerManagerOptions {
  connection: ConnectionOptions;
  logger: Logger;
  deadLetterSink: DeadLetterSink;
  prefix?: string;
  clock?: () => Date;
  /** Injected factory for Redis-free unit tests. */
  workerFactory?: (
    queueName: QueueName,
    processor: (job: JobSnapshot) => Promise<unknown>,
    options: {
      connection: ConnectionOptions;
      prefix: string;
      concurrency: number;
      lockDuration: number;
      stalledInterval: number;
      maxStalledCount: number;
    },
  ) => WorkerLike;
}

/**
 * Throws an unrecoverable BullMQ error so permanent validation/domain failures skip remaining
 * exponential retries and route straight to the dead-letter queue.
 */
export function unrecoverableJobError(message: string): UnrecoverableError {
  return new UnrecoverableError(message);
}

/** Returns true when `err` marks a permanent BullMQ `UnrecoverableError`. */
export function isUnrecoverableError(err: unknown): boolean {
  return (
    err instanceof UnrecoverableError || (err instanceof Error && err.name === 'UnrecoverableError')
  );
}

/** Returns true when a job has exhausted its retry budget or raised an unrecoverable error. */
export function isTerminalJobFailure(
  attemptsMade: number,
  maxAttempts: number,
  err: unknown,
): boolean {
  if (isUnrecoverableError(err)) return true;
  return attemptsMade >= Math.max(1, maxAttempts);
}

function readCorrelationId(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const candidate = (data as Record<string, unknown>).correlationId;
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : undefined;
}

/** Registry managing active BullMQ worker instances and graceful draining. */
export interface WorkerManager {
  readonly prefix: string;
  register<TData, TResult>(definition: WorkerDefinition<TData, TResult>): WorkerLike;
  listWorkerQueues(): QueueName[];
  close(): Promise<void>;
}

/**
 * Manages BullMQ worker lifecycle:
 * - Prevents duplicate workers per queue in one process.
 * - Logs structured timing/outcome fields without ever logging raw job payloads (PII/secret safe).
 * - Forwards only terminal failures (exhausted attempts or `UnrecoverableError`) to the DLQ sink.
 * - Safely absorbs DLQ sink errors and Redis worker errors so the worker process never crashes.
 * - Supports idempotent graceful shutdown draining in-flight jobs.
 */
export function createWorkerManager(options: WorkerManagerOptions): WorkerManager {
  const prefix = options.prefix?.trim() || DEFAULT_QUEUE_PREFIX;
  const now = options.clock ?? (() => new Date());
  const workers = new Map<QueueName, WorkerLike>();
  let closed = false;

  const factory =
    options.workerFactory ??
    ((queueName, processor, opts) =>
      new Worker(
        queueName,
        (job: Job) =>
          processor({
            id: job.id,
            name: job.name,
            data: job.data,
            attemptsMade: job.attemptsMade,
            opts: { attempts: job.opts.attempts },
          }),
        opts,
      ));

  const register = <TData, TResult>(definition: WorkerDefinition<TData, TResult>): WorkerLike => {
    if (closed) {
      throw new Error('Worker manager is already closed');
    }
    if (workers.has(definition.queueName)) {
      throw new Error(`Worker for queue "${definition.queueName}" is already registered`);
    }
    const concurrency = definition.concurrency ?? DEFAULT_WORKER_CONCURRENCY;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new RangeError('concurrency must be an integer >= 1');
    }

    const fallbackMaxAttempts = definition.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS;

    const worker: WorkerLike = factory(
      definition.queueName,
      async (job) => {
        const startedAt = Date.now();
        const jobId = job.id ?? 'unknown';
        const maxAttempts = job.opts.attempts ?? fallbackMaxAttempts;
        const correlationId = readCorrelationId(job.data);
        const ctx: ProcessorContext = {
          jobId,
          jobName: job.name,
          queueName: definition.queueName,
          attemptsMade: job.attemptsMade,
          maxAttempts,
          ...(correlationId ? { correlationId } : {}),
        };

        options.logger.debug(
          {
            queueName: definition.queueName,
            jobId,
            jobName: job.name,
            attemptsMade: job.attemptsMade,
            maxAttempts,
            ...(correlationId ? { correlationId } : {}),
          },
          'BullMQ job started',
        );

        const result = await definition.processor(job.data as TData, ctx);

        options.logger.info(
          {
            queueName: definition.queueName,
            jobId,
            jobName: job.name,
            attemptsMade: job.attemptsMade,
            durationMs: Date.now() - startedAt,
            ...(correlationId ? { correlationId } : {}),
          },
          'BullMQ job completed',
        );

        return result;
      },
      {
        connection: options.connection,
        prefix,
        concurrency,
        lockDuration: DEFAULT_LOCK_DURATION_MS,
        stalledInterval: DEFAULT_STALLED_INTERVAL_MS,
        maxStalledCount: DEFAULT_MAX_STALLED_COUNT,
      },
    );

    worker.on('failed', (job, err) => {
      const jobId = job?.id ?? 'unknown';
      const jobName = job?.name ?? 'unknown';
      const attemptsMade = job?.attemptsMade ?? 0;
      const maxAttempts = job?.opts.attempts ?? fallbackMaxAttempts;
      const correlationId = readCorrelationId(job?.data);
      const terminal = isTerminalJobFailure(attemptsMade, maxAttempts, err);

      options.logger.warn(
        {
          queueName: definition.queueName,
          jobId,
          jobName,
          attemptsMade,
          maxAttempts,
          terminal,
          reason: truncateFailedReason(err),
          ...(correlationId ? { correlationId } : {}),
        },
        terminal ? 'BullMQ job permanently failed' : 'BullMQ job failed (will retry)',
      );

      if (!terminal) return;

      const payload: DeadLetterPayload = {
        sourceQueue: definition.queueName,
        originalJobId: jobId,
        jobName,
        failedReason: truncateFailedReason(err),
        attemptsMade,
        maxAttempts,
        failedAt: now().toISOString(),
        ...(correlationId ? { correlationId } : {}),
      };

      void Promise.resolve(options.deadLetterSink(payload)).catch((dlqErr: unknown) => {
        options.logger.error(
          {
            queueName: definition.queueName,
            jobId,
            err: dlqErr,
          },
          'Failed to enqueue job to dead-letter queue',
        );
      });
    });

    worker.on('error', (err) => {
      options.logger.warn({ queueName: definition.queueName, err }, 'BullMQ worker error');
    });

    workers.set(definition.queueName, worker);
    return worker;
  };

  return {
    prefix,
    register,
    listWorkerQueues() {
      return [...workers.keys()];
    },
    async close() {
      if (closed) return;
      closed = true;
      const active = [...workers.values()];
      workers.clear();
      await Promise.allSettled(active.map((w) => w.close()));
    },
  };
}
