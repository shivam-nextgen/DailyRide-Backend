import type { Env } from '../../config/env.js';
import { FakeMapsProvider } from './fake-maps-provider.js';
import { GoogleMapsProvider } from './google-maps-provider.js';
import type { MapsProvider } from './maps-provider.js';
import {
  DEFAULT_MAPS_POLICY,
  withMapsResilience,
  type MapsResilienceDependencies,
  type MapsRetryPolicy,
} from './resilient-maps-provider.js';

export { FakeMapsProvider } from './fake-maps-provider.js';
export { GoogleMapsProvider } from './google-maps-provider.js';
export {
  DEFAULT_CIRCUIT_BREAKER_CONFIG,
  DEFAULT_MAPS_POLICY,
  InMemoryCircuitBreaker,
  mapsErrorToAppError,
  withMapsResilience,
  type CircuitBreaker,
  type CircuitBreakerConfig,
  type CircuitState,
  type MapsQuotaObserver,
  type MapsResilienceDependencies,
  type MapsRetryPolicy,
} from './resilient-maps-provider.js';
export {
  RedisCircuitBreaker,
  RedisMapsQuotaObserver,
  type MapsDailyLimits,
  type MapsRedisClient,
  type RedisCircuitBreakerOptions,
  type RedisMapsQuotaOptions,
} from './redis-resilience.js';
export {
  MapsProviderError,
  autocompleteInputSchema,
  computeRouteInputSchema,
  lngLatSchema,
  placeDetailsInputSchema,
  reverseGeocodeInputSchema,
  type AutocompleteInput,
  type ComputedRoute,
  type ComputeRouteInput,
  type GeocodedAddress,
  type LngLat,
  type MapsCallOptions,
  type MapsErrorCode,
  type MapsOperation,
  type MapsProvider,
  type PlaceDetails,
  type PlaceDetailsInput,
  type PlacePrediction,
  type ReverseGeocodeInput,
} from './maps-provider.js';

export type MapsProviderEnv = Pick<Env, 'MAPS_PROVIDER' | 'GOOGLE_MAPS_SERVER_KEY'>;

export interface CreateMapsProviderOptions {
  policy?: MapsRetryPolicy;
  dependencies?: MapsResilienceDependencies;
  /** Replaces global fetch for the Google Maps adapter. For tests. */
  fetchFn?: typeof fetch;
}

/**
 * Builds the Maps provider chosen by `MAPS_PROVIDER`, wrapped in timeout, retry, quota hooks and
 * circuit-breaker protection. Production refuses `MAPS_PROVIDER=fake` via `env.ts`.
 */
export function createMapsProvider(
  env: MapsProviderEnv,
  options: CreateMapsProviderOptions = {},
): MapsProvider {
  let provider: MapsProvider;
  switch (env.MAPS_PROVIDER) {
    case 'fake':
      provider = new FakeMapsProvider();
      break;
    case 'google':
      if (!env.GOOGLE_MAPS_SERVER_KEY) {
        throw new Error('GOOGLE_MAPS_SERVER_KEY is required when MAPS_PROVIDER=google.');
      }
      provider = new GoogleMapsProvider({
        apiKey: env.GOOGLE_MAPS_SERVER_KEY,
        ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
      });
      break;
  }
  return withMapsResilience(provider, options.policy ?? DEFAULT_MAPS_POLICY, options.dependencies);
}

let shared: MapsProvider | undefined;

/** The process-wide Maps provider. Created on first use from the validated environment. */
export function getMapsProvider(env: MapsProviderEnv): MapsProvider {
  shared ??= createMapsProvider(env);
  return shared;
}

/** Test helper: drops the cached provider. */
export function resetMapsProvider(): void {
  shared = undefined;
}
