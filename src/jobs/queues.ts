import { createHash } from 'node:crypto';
import { Queue, type ConnectionOptions, type JobsOptions } from 'bullmq';

/** Matches the `dailyride:socket.io` Redis namespace convention. */
export const DEFAULT_QUEUE_PREFIX = 'dailyride';

/** Centralized queue registry matching existing repository domain seams. */
export const QUEUE_NAMES = {
  BOOKING_EXPIRY: 'booking-expiry',
  WALLET_HOLD_EXPIRY: 'wallet-hold-expiry',
  BOOKING_SETTLEMENT: 'booking-settlement',
  OUTBOX_DISPATCH: 'outbox-dispatch',
  RECURRING_RIDES: 'recurring-rides',
  NOTIFICATIONS: 'notifications',
  OCR_PROCESSING: 'ocr-processing',
  DEAD_LETTER: 'dead-letter',
} as const;

/** Deterministic BullMQ job ID so duplicate OCR triggers for the same document collapse to one job. */
export function ocrJobId(documentId: string): string {
  return `ocr-${documentId}`;
}

/** Union of all declared BullMQ queue identifiers. */
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Immutable list of every registered queue name. */
export const ALL_QUEUE_NAMES: readonly QueueName[] = Object.values(QUEUE_NAMES);

export const DEFAULT_MAX_JOB_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_DELAY_MS = 1_000;
export const MAX_FAILED_REASON_LENGTH = 1_000;
const MAX_SAFE_JOB_ID_LENGTH = 120;
const SAFE_JOB_ID_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Bounded retention and exponential retry defaults so completed/failed jobs never exhaust Redis
 * memory and transient downstream failures (FCM/SMS/Mongo elections) recover smoothly.
 */
export const DEFAULT_JOB_OPTIONS: Readonly<JobsOptions> = Object.freeze({
  attempts: DEFAULT_MAX_JOB_ATTEMPTS,
  backoff: {
    type: 'exponential',
    delay: DEFAULT_BACKOFF_DELAY_MS,
  },
  removeOnComplete: {
    age: 24 * 3600,
    count: 1_000,
  },
  removeOnFail: {
    age: 7 * 24 * 3600,
    count: 5_000,
  },
});

/** Retention policy for dead-letter jobs (no retries; kept 30 days for manual triage). */
export const DEAD_LETTER_JOB_OPTIONS: Readonly<JobsOptions> = Object.freeze({
  attempts: 1,
  removeOnComplete: {
    age: 30 * 24 * 3600,
    count: 10_000,
  },
  removeOnFail: {
    age: 30 * 24 * 3600,
    count: 10_000,
  },
});

/** Safe metadata recorded in the dead-letter queue when a job terminally fails. */
export interface DeadLetterPayload {
  sourceQueue: string;
  originalJobId: string;
  jobName: string;
  failedReason: string;
  attemptsMade: number;
  maxAttempts: number;
  failedAt: string;
  /** Optional safe summary metadata (never include raw secrets/PII). */
  correlationId?: string | undefined;
}

/** Minimal job reference returned by BullMQ `queue.add`. */
export interface AddedJobRef {
  id?: string | undefined;
}

/** Minimal BullMQ queue interface enabling unit tests without a live Redis socket. */
export interface QueueLike {
  readonly name: string;
  add(name: string, data: unknown, opts?: JobsOptions): Promise<AddedJobRef>;
  close(): Promise<void>;
}

/** Options controlling idempotent job deduplication, delay, retries, and priority. */
export interface EnqueueOptions {
  /** Required or recommended logical key ensuring duplicate producers collapse to one job. */
  idempotencyKey?: string | undefined;
  delayMs?: number | undefined;
  attempts?: number | undefined;
  backoffDelayMs?: number | undefined;
  priority?: number | undefined;
  jobOptions?: Omit<JobsOptions, 'jobId' | 'delay' | 'attempts' | 'priority'> | undefined;
}

/** Result returned after enqueueing a job into a registered queue. */
export interface EnqueueResult {
  jobId: string;
  queueName: QueueName;
  jobName: string;
}

/** Configuration accepted by `createQueueRegistry`. */
export interface QueueRegistryOptions {
  connection: ConnectionOptions;
  prefix?: string;
  defaultJobOptions?: JobsOptions;
  /** Injected factory for Redis-free unit tests. */
  queueFactory?: (
    name: QueueName,
    options: { connection: ConnectionOptions; prefix: string; defaultJobOptions: JobsOptions },
  ) => QueueLike;
}

/** Extracts and truncates a safe failure message for dead-letter logs and records. */
export function truncateFailedReason(reason: unknown): string {
  const raw =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : 'Unknown worker failure';
  return raw.length > MAX_FAILED_REASON_LENGTH ? raw.slice(0, MAX_FAILED_REASON_LENGTH) : raw;
}

/**
 * Builds a deterministic, BullMQ-safe custom `jobId`.
 * BullMQ forbids `:` in custom job IDs; unsafe or overly long keys are hashed with SHA-256 so
 * distinct logical keys never collide after character stripping.
 */
export function buildIdempotentJobId(queueName: string, key: string): string {
  const trimmedQueue = queueName.trim();
  const trimmedKey = key.trim();
  if (!trimmedQueue) {
    throw new RangeError('queueName must be a non-empty string');
  }
  if (!trimmedKey) {
    throw new RangeError('idempotencyKey must be a non-empty string');
  }

  const candidate = `${trimmedQueue}__${trimmedKey}`;
  if (
    candidate.length <= MAX_SAFE_JOB_ID_LENGTH &&
    SAFE_JOB_ID_SEGMENT.test(trimmedQueue) &&
    SAFE_JOB_ID_SEGMENT.test(trimmedKey)
  ) {
    return candidate;
  }

  const digest = createHash('sha256')
    .update(`${trimmedQueue}\0${trimmedKey}`)
    .digest('hex')
    .slice(0, 32);
  const safeQueue = trimmedQueue.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'queue';
  return `${safeQueue}__${digest}`;
}

/** Registry owning BullMQ producer queues and dead-letter enqueueing. */
export interface QueueRegistry {
  readonly prefix: string;
  register(name: QueueName): QueueLike;
  registerAll(): void;
  get(name: QueueName): QueueLike;
  listQueueNames(): QueueName[];
  enqueue<TData>(
    queueName: QueueName,
    jobName: string,
    data: TData,
    options?: EnqueueOptions,
  ): Promise<EnqueueResult>;
  enqueueDeadLetter(payload: DeadLetterPayload): Promise<EnqueueResult>;
  close(): Promise<void>;
}

const KNOWN_QUEUE_SET = new Set<string>(ALL_QUEUE_NAMES);

/** Type guard verifying that a string is a declared `QueueName`. */
export function isKnownQueueName(name: string): name is QueueName {
  return KNOWN_QUEUE_SET.has(name);
}

/**
 * Centralized BullMQ queue registry with safe idempotent enqueueing, bounded retention defaults,
 * dedicated dead-letter queue routing, and idempotent graceful shutdown.
 */
export function createQueueRegistry(options: QueueRegistryOptions): QueueRegistry {
  const prefix = options.prefix?.trim() || DEFAULT_QUEUE_PREFIX;
  const baseDefaults: JobsOptions = { ...DEFAULT_JOB_OPTIONS, ...options.defaultJobOptions };
  const queues = new Map<QueueName, QueueLike>();
  let closed = false;

  const factory = options.queueFactory ?? ((name: QueueName, opts) => new Queue(name, opts));

  const register = (name: QueueName): QueueLike => {
    if (closed) {
      throw new Error('Queue registry is already closed');
    }
    const existing = queues.get(name);
    if (existing) {
      throw new Error(`Queue "${name}" is already registered`);
    }
    const queueDefaults =
      name === QUEUE_NAMES.DEAD_LETTER ? { ...DEAD_LETTER_JOB_OPTIONS } : { ...baseDefaults };
    const queue = factory(name, {
      connection: options.connection,
      prefix,
      defaultJobOptions: queueDefaults,
    });
    queues.set(name, queue);
    return queue;
  };

  const get = (name: QueueName): QueueLike => {
    const queue = queues.get(name);
    if (!queue) {
      throw new Error(`Queue "${name}" is not registered`);
    }
    return queue;
  };

  const enqueue = async <TData>(
    queueName: QueueName,
    jobName: string,
    data: TData,
    enqueueOptions: EnqueueOptions = {},
  ): Promise<EnqueueResult> => {
    const queue = get(queueName);
    const trimmedJobName = jobName.trim();
    if (!trimmedJobName) {
      throw new RangeError('jobName must be a non-empty string');
    }

    const jobOptions: JobsOptions = {
      ...enqueueOptions.jobOptions,
    };
    if (enqueueOptions.idempotencyKey !== undefined) {
      jobOptions.jobId = buildIdempotentJobId(queueName, enqueueOptions.idempotencyKey);
    }
    if (enqueueOptions.delayMs !== undefined) {
      if (!Number.isFinite(enqueueOptions.delayMs) || enqueueOptions.delayMs < 0) {
        throw new RangeError('delayMs must be a non-negative finite number');
      }
      jobOptions.delay = Math.trunc(enqueueOptions.delayMs);
    }
    if (enqueueOptions.attempts !== undefined) {
      if (!Number.isInteger(enqueueOptions.attempts) || enqueueOptions.attempts < 1) {
        throw new RangeError('attempts must be an integer >= 1');
      }
      jobOptions.attempts = enqueueOptions.attempts;
    }
    if (enqueueOptions.backoffDelayMs !== undefined) {
      if (!Number.isFinite(enqueueOptions.backoffDelayMs) || enqueueOptions.backoffDelayMs < 0) {
        throw new RangeError('backoffDelayMs must be a non-negative finite number');
      }
      jobOptions.backoff = {
        type: 'exponential',
        delay: Math.trunc(enqueueOptions.backoffDelayMs),
      };
    }
    if (enqueueOptions.priority !== undefined) {
      jobOptions.priority = enqueueOptions.priority;
    }

    const added = await queue.add(trimmedJobName, data, jobOptions);
    const jobId = added.id ?? jobOptions.jobId ?? trimmedJobName;
    return { jobId, queueName, jobName: trimmedJobName };
  };

  const enqueueDeadLetter = async (payload: DeadLetterPayload): Promise<EnqueueResult> => {
    const sanitized: DeadLetterPayload = {
      sourceQueue: payload.sourceQueue,
      originalJobId: payload.originalJobId,
      jobName: payload.jobName,
      failedReason: truncateFailedReason(payload.failedReason),
      attemptsMade: payload.attemptsMade,
      maxAttempts: payload.maxAttempts,
      failedAt: payload.failedAt,
      ...(payload.correlationId ? { correlationId: payload.correlationId } : {}),
    };
    return enqueue(QUEUE_NAMES.DEAD_LETTER, 'dead-letter', sanitized, {
      idempotencyKey: `${payload.sourceQueue}:${payload.originalJobId}`,
      attempts: 1,
    });
  };

  return {
    prefix,
    register,
    registerAll() {
      for (const name of ALL_QUEUE_NAMES) {
        if (!queues.has(name)) {
          register(name);
        }
      }
    },
    get,
    listQueueNames() {
      return [...queues.keys()];
    },
    enqueue,
    enqueueDeadLetter,
    async close() {
      if (closed) return;
      closed = true;
      const toClose = [...queues.values()];
      queues.clear();
      await Promise.allSettled(toClose.map((q) => q.close()));
    },
  };
}
