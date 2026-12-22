import { jest } from '@jest/globals';
import { AppError } from '../../../src/errors/app-error.js';
import {
  InMemoryCircuitBreaker,
  MapsProviderError,
  withMapsResilience,
  type MapsProvider,
} from '../../../src/services/maps/index.js';

function stubProvider(overrides: Partial<MapsProvider> = {}): MapsProvider {
  const unexpected = () => Promise.reject(new Error('not stubbed'));
  return {
    name: 'stub',
    autocomplete: unexpected,
    getPlaceDetails: unexpected,
    reverseGeocode: unexpected,
    computeRoute: unexpected,
    ...overrides,
  };
}

const silentLogger = {
  warn: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  fatal: jest.fn(),
  trace: jest.fn(),
  silent: jest.fn(),
  level: 'silent',
} as unknown as Parameters<typeof withMapsResilience>[2] extends { logger?: infer L }
  ? NonNullable<L>
  : never;

describe('InMemoryCircuitBreaker', () => {
  it('opens after consecutive failures, fails fast, then recovers through half-open', () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 2, resetTimeoutMs: 10_000 },
      () => time,
    );

    expect(breaker.state).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);

    breaker.onFailure();
    expect(breaker.state).toBe('closed');
    breaker.onFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.allowRequest()).toBe(false);

    time += 10_000;
    expect(breaker.state).toBe('half-open');
    expect(breaker.allowRequest()).toBe(true);
    // While the single half-open probe is in flight, concurrent callers are blocked.
    expect(breaker.allowRequest()).toBe(false);

    breaker.onSuccess();
    expect(breaker.state).toBe('closed');
    expect(breaker.allowRequest()).toBe(true);
  });

  it('re-opens immediately if a half-open probe fails', () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 1, resetTimeoutMs: 5_000 },
      () => time,
    );
    breaker.onFailure();
    expect(breaker.state).toBe('open');

    time += 5_000;
    expect(breaker.allowRequest()).toBe(true);
    breaker.onFailure();
    expect(breaker.state).toBe('open');
    expect(breaker.allowRequest()).toBe(false);
  });
});

describe('withMapsResilience', () => {
  const policy = {
    timeoutMs: 50,
    maxAttempts: 3,
    baseDelayMs: 10,
    maxDelayMs: 50,
    totalTimeoutMs: 500,
  };

  it('retries transient UNAVAILABLE failures and succeeds', async () => {
    const computeRoute = jest
      .fn<MapsProvider['computeRoute']>()
      .mockRejectedValueOnce(new MapsProviderError('UNAVAILABLE', '503'))
      .mockResolvedValueOnce({
        encodedPolyline: 'abc',
        distanceMeters: 1000,
        durationSeconds: 120,
        provider: 'stub',
      });
    const afterCall = jest.fn();
    const wrapped = withMapsResilience(stubProvider({ computeRoute }), policy, {
      sleep: () => Promise.resolve(),
      random: () => 0,
      logger: silentLogger,
      quota: { afterCall },
    });

    const route = await wrapped.computeRoute({ origin: [72.8, 21.2], destination: [72.7, 21.1] });
    expect(route.distanceMeters).toBe(1000);
    expect(computeRoute).toHaveBeenCalledTimes(2);
    expect(afterCall).toHaveBeenCalledWith('compute_route', { ok: true, attempts: 2 });
  });

  it('does not retry QUOTA_EXCEEDED and maps it to 503 SERVICE_UNAVAILABLE', async () => {
    const computeRoute = jest
      .fn<MapsProvider['computeRoute']>()
      .mockRejectedValue(new MapsProviderError('QUOTA_EXCEEDED', 'daily limit'));
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 10_000 });
    const wrapped = withMapsResilience(stubProvider({ computeRoute }), policy, {
      sleep: () => Promise.resolve(),
      logger: silentLogger,
      circuitBreaker: breaker,
    });

    const err = (await wrapped
      .computeRoute({ origin: [72.8, 21.2], destination: [72.7, 21.1] })
      .catch((e: unknown) => e)) as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe('SERVICE_UNAVAILABLE');
    expect(err.retryAfterSeconds).toBe(30);
    expect(computeRoute).toHaveBeenCalledTimes(1);
    // Billing/quota errors should not trip the outage circuit breaker.
    expect(breaker.state).toBe('closed');
  });

  it('fails fast with SERVICE_UNAVAILABLE when the circuit breaker is open', async () => {
    const autocomplete = jest.fn<MapsProvider['autocomplete']>();
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
    breaker.onFailure();
    const afterCall = jest.fn();
    const wrapped = withMapsResilience(stubProvider({ autocomplete }), policy, {
      logger: silentLogger,
      circuitBreaker: breaker,
      quota: { afterCall },
    });

    const err = (await wrapped
      .autocomplete({ query: 'Surat' })
      .catch((e: unknown) => e)) as AppError;
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe('SERVICE_UNAVAILABLE');
    expect(autocomplete).not.toHaveBeenCalled();
    expect(afterCall).toHaveBeenCalledWith('autocomplete', {
      ok: false,
      errorCode: 'CIRCUIT_OPEN',
      attempts: 0,
    });
  });

  it('maps INVALID_INPUT to 422 VALIDATION_ERROR and ZERO_RESULTS to 404 NOT_FOUND', async () => {
    const wrapped = withMapsResilience(
      stubProvider({
        autocomplete: () => Promise.reject(new MapsProviderError('INVALID_INPUT', 'bad input')),
        reverseGeocode: () => Promise.reject(new MapsProviderError('ZERO_RESULTS', 'no results')),
      }),
      policy,
      { logger: silentLogger },
    );

    await expect(wrapped.autocomplete({ query: 'Surat' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
    await expect(wrapped.reverseGeocode({ location: [72.8, 21.2] })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      statusCode: 404,
    });
  });

  it('times out hung calls and trips the circuit breaker after threshold', async () => {
    const breaker = new InMemoryCircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 });
    const wrapped = withMapsResilience(
      stubProvider({
        reverseGeocode: () => new Promise(() => undefined),
      }),
      { ...policy, maxAttempts: 1, timeoutMs: 15, totalTimeoutMs: 100 },
      { logger: silentLogger, circuitBreaker: breaker },
    );

    await expect(wrapped.reverseGeocode({ location: [72.8, 21.2] })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(breaker.state).toBe('open');
  });

  it('releases the half-open probe when a non-tripping error happens', async () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 1, resetTimeoutMs: 5_000 },
      () => time,
    );
    breaker.onFailure();
    time += 5_000;

    const wrapped = withMapsResilience(
      stubProvider({
        autocomplete: () => Promise.reject(new MapsProviderError('QUOTA_EXCEEDED', 'daily limit')),
      }),
      { ...policy, maxAttempts: 1 },
      { logger: silentLogger, circuitBreaker: breaker },
    );

    await expect(wrapped.autocomplete({ query: 'Surat' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryAfterSeconds: 30,
    });
    expect(breaker.state).toBe('open');
    time += 5_000;
    expect(breaker.allowRequest()).toBe(true);
  });

  it('maps quota beforeCall rejections to safe AppError and releases half-open probe', async () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 1, resetTimeoutMs: 5_000 },
      () => time,
    );
    breaker.onFailure();
    time += 5_000;
    const autocomplete = jest.fn<MapsProvider['autocomplete']>();
    const afterCall = jest.fn();
    const wrapped = withMapsResilience(stubProvider({ autocomplete }), policy, {
      logger: silentLogger,
      circuitBreaker: breaker,
      quota: {
        beforeCall: () => Promise.reject(new MapsProviderError('QUOTA_EXCEEDED', 'cap reached')),
        afterCall,
      },
    });

    await expect(wrapped.autocomplete({ query: 'Surat' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryAfterSeconds: 30,
    });
    expect(autocomplete).not.toHaveBeenCalled();
    expect(afterCall).toHaveBeenCalledWith('autocomplete', {
      ok: false,
      errorCode: 'QUOTA_EXCEEDED',
      attempts: 0,
    });
    expect(breaker.state).toBe('open');
  });

  it('releases the half-open probe when a non-tripping error happens', async () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 1, resetTimeoutMs: 5_000 },
      () => time,
    );
    breaker.onFailure();
    time += 5_000;

    const wrapped = withMapsResilience(
      stubProvider({
        autocomplete: () => Promise.reject(new MapsProviderError('QUOTA_EXCEEDED', 'daily limit')),
      }),
      { ...policy, maxAttempts: 1 },
      { logger: silentLogger, circuitBreaker: breaker },
    );

    await expect(wrapped.autocomplete({ query: 'Surat' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryAfterSeconds: 30,
    });
    expect(breaker.state).toBe('open');
    time += 5_000;
    expect(breaker.allowRequest()).toBe(true);
  });

  it('maps quota beforeCall rejections to safe AppError and releases half-open probe', async () => {
    let time = 1_000;
    const breaker = new InMemoryCircuitBreaker(
      { failureThreshold: 1, resetTimeoutMs: 5_000 },
      () => time,
    );
    breaker.onFailure();
    time += 5_000;
    const autocomplete = jest.fn<MapsProvider['autocomplete']>();
    const afterCall = jest.fn();
    const wrapped = withMapsResilience(stubProvider({ autocomplete }), policy, {
      logger: silentLogger,
      circuitBreaker: breaker,
      quota: {
        beforeCall: () => Promise.reject(new MapsProviderError('QUOTA_EXCEEDED', 'cap reached')),
        afterCall,
      },
    });

    await expect(wrapped.autocomplete({ query: 'Surat' })).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      retryAfterSeconds: 30,
    });
    expect(autocomplete).not.toHaveBeenCalled();
    expect(afterCall).toHaveBeenCalledWith('autocomplete', {
      ok: false,
      errorCode: 'QUOTA_EXCEEDED',
      attempts: 0,
    });
    expect(breaker.state).toBe('open');
  });
});
