/**
 * Shared resilience primitives (timeouts, exponential backoff with jitter, and AbortController racing)
 * used by Redis, SMS, Maps, and Notification adapters.
 */

export interface RetryPolicy {
  /** Longest a single attempt may take in milliseconds. */
  timeoutMs: number;
  /** Maximum attempts including the initial try. */
  maxAttempts: number;
  /** Wait before attempt 2 in milliseconds; doubles each retry. */
  baseDelayMs: number;
  /** Upper bound for retry backoff delay in milliseconds. */
  maxDelayMs: number;
  /** Hard end-to-end time budget across attempts and waits in milliseconds. */
  totalTimeoutMs: number;
}

/** Validates retry/timeout policy bounds at setup time so misconfigurations fail fast. */
export function assertValidRetryPolicy(
  policy: Pick<RetryPolicy, 'timeoutMs' | 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs'> & {
    totalTimeoutMs?: number | undefined;
  },
): void {
  const isPositive = (value: number): boolean => Number.isFinite(value) && value > 0;
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new RangeError('maxAttempts must be an integer of at least 1');
  }
  if (!isPositive(policy.timeoutMs)) {
    throw new RangeError('timeoutMs must be positive');
  }
  if (policy.totalTimeoutMs !== undefined && !isPositive(policy.totalTimeoutMs)) {
    throw new RangeError('totalTimeoutMs must be positive');
  }
  if (!(policy.baseDelayMs >= 0) || !(policy.maxDelayMs >= policy.baseDelayMs)) {
    throw new RangeError('baseDelayMs must be 0 or more and not exceed maxDelayMs');
  }
}

/**
 * Exponential backoff delay (`base * 2^(attempt - 1)`), capped at `maxDelayMs`, plus up to
 * 20% random jitter to prevent synchronized thundering-herd retries across instances.
 */
export function computeBackoffDelay(
  attempt: number,
  policy: Pick<RetryPolicy, 'baseDelayMs' | 'maxDelayMs'>,
  random: () => number = Math.random,
): number {
  const exponential = Math.min(
    policy.baseDelayMs * 2 ** Math.max(attempt - 1, 0),
    policy.maxDelayMs,
  );
  return Math.round(exponential + exponential * 0.2 * random());
}

/** Async sleep helper that resolves after `milliseconds`. */
export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * Races `promise` against a millisecond deadline, clearing the timer as soon as either settles.
 * Optionally builds a domain-specific error via `onTimeout`.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: (ms: number) => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        onTimeout ? onTimeout(timeoutMs) : new Error(`Timed out after ${String(timeoutMs)} ms`),
      );
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Runs an `AbortSignal`-aware async call bounded by `timeoutMs`, aborting the controller on timeout
 * and swallowing late rejections from the underlying call so no unhandled rejection leaks.
 */
export async function runWithAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  onTimeout: (ms: number) => Error,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(onTimeout(timeoutMs));
    }, timeoutMs);
  });

  // Ensure synchronous throws turn into rejections and late rejections after timeout are caught.
  const call = new Promise<T>((resolve) => {
    resolve(fn(controller.signal));
  });
  call.catch(() => undefined);

  try {
    return await Promise.race([call, timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
