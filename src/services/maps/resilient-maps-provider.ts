import type { Logger } from 'pino';
import { getLogger } from '../../config/logger.js';
import { AppError } from '../../errors/app-error.js';
import {
  MapsProviderError,
  type MapsCallOptions,
  type MapsOperation,
  type MapsProvider,
} from './maps-provider.js';

/**
 * Timeout, retry, quota-hook and circuit-breaker policy wrapping every Maps provider.
 *
 * - `TIMEOUT`, `RATE_LIMITED` and `UNAVAILABLE` are retried with exponential backoff + jitter.
 * - `QUOTA_EXCEEDED`, `REJECTED`, `INVALID_INPUT`, `NOT_FOUND`, `ZERO_RESULTS` and `CIRCUIT_OPEN`
 *   are NOT retried (retrying quota/billing failures worsens cost and latency).
 * - Repeated transient failures open the circuit breaker so requests fail fast until `resetTimeoutMs`
 *   elapses, then one probe request tests recovery.
 */
export interface MapsRetryPolicy {
  timeoutMs: number;
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  totalTimeoutMs: number;
}

export const DEFAULT_MAPS_POLICY: MapsRetryPolicy = {
  timeoutMs: 4_000,
  maxAttempts: 2,
  baseDelayMs: 150,
  maxDelayMs: 1_000,
  totalTimeoutMs: 9_000,
};

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerConfig {
  /** Consecutive transient failures required to open the circuit. */
  failureThreshold: number;
  /** Time to wait while open before letting one probe request through. */
  resetTimeoutMs: number;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,
  resetTimeoutMs: 30_000,
};

export interface CircuitBreaker {
  readonly state?: CircuitState;
  /** Returns true if a call may proceed right now; false means fail fast with CIRCUIT_OPEN. */
  allowRequest(): boolean | Promise<boolean>;
  onSuccess(): void | Promise<void>;
  onFailure(): void | Promise<void>;
  /** Releases an in-flight half-open probe when a non-tripping error occurs (e.g. INVALID_INPUT or QUOTA_EXCEEDED). */
  releaseProbe(): void | Promise<void>;
}

/** In-memory circuit breaker. A shared Redis-backed breaker can replace this via the same interface. */
export class InMemoryCircuitBreaker implements CircuitBreaker {
  private currentState: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs = 0;
  private probeInFlight = false;

  constructor(
    private readonly config: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER_CONFIG,
    private readonly now: () => number = Date.now,
  ) {}

  get state(): CircuitState {
    if (
      this.currentState === 'open' &&
      this.now() - this.openedAtMs >= this.config.resetTimeoutMs
    ) {
      return 'half-open';
    }
    return this.currentState;
  }

  allowRequest(): boolean {
    const state = this.state;
    if (state === 'open') return false;
    if (state === 'half-open') {
      if (this.probeInFlight) return false;
      this.currentState = 'half-open';
      this.probeInFlight = true;
      return true;
    }
    return true;
  }

  onSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.currentState = 'closed';
  }

  onFailure(): void {
    this.probeInFlight = false;
    if (this.currentState === 'half-open') {
      this.currentState = 'open';
      this.openedAtMs = this.now();
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.config.failureThreshold) {
      this.currentState = 'open';
      this.openedAtMs = this.now();
    }
  }

  releaseProbe(): void {
    if (this.currentState === 'half-open' && this.probeInFlight) {
      // Return to open without incrementing failures, so another probe can run after resetTimeoutMs.
      this.probeInFlight = false;
      this.currentState = 'open';
      this.openedAtMs = this.now();
    }
  }
}

/** Optional seam for tracking API call usage / enforcing per-process or shared quotas. */
export interface MapsQuotaObserver {
  beforeCall?(operation: MapsOperation): Promise<void> | void;
  afterCall?(
    operation: MapsOperation,
    outcome: { ok: boolean; errorCode?: string; attempts: number },
  ): void;
}

export interface MapsResilienceDependencies {
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  logger?: Logger;
  circuitBreaker?: CircuitBreaker;
  quota?: MapsQuotaObserver;
}

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });

function backoffDelay(attempt: number, policy: MapsRetryPolicy, random: () => number): number {
  const exponential = Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
  return Math.round(exponential + exponential * 0.2 * random());
}

function toProviderError(error: unknown): MapsProviderError {
  if (error instanceof MapsProviderError) return error;
  return new MapsProviderError('UNEXPECTED', 'The maps adapter failed unexpectedly', {
    cause: error,
  });
}

function shouldTripCircuit(error: MapsProviderError): boolean {
  return error.code === 'TIMEOUT' || error.code === 'UNAVAILABLE';
}

/** Converts a MapsProviderError into a safe client-facing AppError (provider details stay in `cause`). */
export function mapsErrorToAppError(error: MapsProviderError): AppError {
  switch (error.code) {
    case 'INVALID_INPUT':
      return new AppError('VALIDATION_ERROR', 'Invalid location or route input.', { cause: error });
    case 'NOT_FOUND':
    case 'ZERO_RESULTS':
      return new AppError('NOT_FOUND', 'No matching location or route found.', { cause: error });
    case 'QUOTA_EXCEEDED':
    case 'RATE_LIMITED':
      return new AppError(
        'SERVICE_UNAVAILABLE',
        'Maps service is temporarily busy. Please try again shortly.',
        { retryAfterSeconds: 30, cause: error },
      );
    case 'CIRCUIT_OPEN':
    case 'TIMEOUT':
    case 'UNAVAILABLE':
    case 'REJECTED':
    case 'UNEXPECTED':
      return new AppError(
        'SERVICE_UNAVAILABLE',
        'Maps service is temporarily unavailable. Please try again shortly.',
        { retryAfterSeconds: 10, cause: error },
      );
  }
}

async function attemptOnce<T>(
  operation: MapsOperation,
  providerName: string,
  fn: (options: MapsCallOptions) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new MapsProviderError(
          'TIMEOUT',
          `No answer from ${providerName} (${operation}) within ${String(timeoutMs)} ms`,
        ),
      );
    }, timeoutMs);
  });

  const call = new Promise<T>((resolve) => {
    resolve(fn({ signal: controller.signal }));
  });
  call.catch(() => undefined);
  try {
    return await Promise.race([call, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Wraps a MapsProvider with timeout, retry, quota observer hooks and a circuit breaker seam.
 * Callers receive safe `AppError`s on failure.
 */
export function withMapsResilience(
  provider: MapsProvider,
  policy: MapsRetryPolicy = DEFAULT_MAPS_POLICY,
  deps: MapsResilienceDependencies = {},
): MapsProvider {
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;
  const breaker =
    deps.circuitBreaker ?? new InMemoryCircuitBreaker(DEFAULT_CIRCUIT_BREAKER_CONFIG, now);

  async function execute<T>(
    operation: MapsOperation,
    fn: (options: MapsCallOptions) => Promise<T>,
  ): Promise<T> {
    const logger = deps.logger ?? getLogger();
    if (!(await breaker.allowRequest())) {
      const error = new MapsProviderError(
        'CIRCUIT_OPEN',
        `Maps circuit breaker is open for ${provider.name}`,
      );
      logger.warn({ provider: provider.name, operation, code: error.code }, 'Maps call skipped');
      deps.quota?.afterCall?.(operation, { ok: false, errorCode: error.code, attempts: 0 });
      throw mapsErrorToAppError(error);
    }

    try {
      await deps.quota?.beforeCall?.(operation);
    } catch (error) {
      const mapped = toProviderError(error);
      await breaker.releaseProbe();
      deps.quota?.afterCall?.(operation, { ok: false, errorCode: mapped.code, attempts: 0 });
      throw mapsErrorToAppError(mapped);
    }

    const deadline = now() + policy.totalTimeoutMs;
    let lastError: MapsProviderError | undefined;
    let attempts = 0;

    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      const remaining = deadline - now();
      if (remaining <= 0) break;
      attempts = attempt;

      try {
        const result = await attemptOnce(
          operation,
          provider.name,
          fn,
          Math.min(policy.timeoutMs, remaining),
        );
        await breaker.onSuccess();
        deps.quota?.afterCall?.(operation, { ok: true, attempts });
        return result;
      } catch (error) {
        lastError = toProviderError(error);
        logger.warn(
          {
            provider: provider.name,
            operation,
            attempt,
            maxAttempts: policy.maxAttempts,
            code: lastError.code,
            retryable: lastError.retryable,
          },
          'Maps attempt failed',
        );
        if (!lastError.retryable || attempt === policy.maxAttempts) break;
        const delay = backoffDelay(attempt, policy, random);
        if (now() + delay >= deadline) break;
        await sleep(delay);
      }
    }

    const finalError =
      lastError ?? new MapsProviderError('TIMEOUT', `Maps time budget ran out for ${operation}`);
    if (shouldTripCircuit(finalError)) await breaker.onFailure();
    else await breaker.releaseProbe();
    deps.quota?.afterCall?.(operation, { ok: false, errorCode: finalError.code, attempts });
    throw mapsErrorToAppError(finalError);
  }

  return {
    name: provider.name,
    autocomplete: (input) => execute('autocomplete', (opts) => provider.autocomplete(input, opts)),
    getPlaceDetails: (input) =>
      execute('place_details', (opts) => provider.getPlaceDetails(input, opts)),
    reverseGeocode: (input) =>
      execute('reverse_geocode', (opts) => provider.reverseGeocode(input, opts)),
    computeRoute: (input) => execute('compute_route', (opts) => provider.computeRoute(input, opts)),
  };
}
