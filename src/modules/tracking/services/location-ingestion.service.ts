import { systemClock } from '@/utils/date.js';
import type {
  LocationHotStore,
  LocationIngestionDependencies,
  LocationIngestionService,
  RedisLocationClient,
  RideOwnershipInfo,
  SanitizedRideLocation,
} from '../interfaces/tracking.interface.js';
import { lookupRideOwnership } from '../repositories/tracking.repository.js';
import { driverLocationPayloadSchema } from '../validations/location-ingestion.validation.js';

/** Redis TTL for hot latest driver location (`ride:{rideId}:loc`). */
export const LOCATION_REDIS_TTL_SECONDS = 120;
/** Minimum interval between accepted updates per ride to throttle GPS floods. */
export const MIN_LOCATION_INTERVAL_MS = 1_000;
/** Maximum allowed clock skew into the future for device timestamps. */
export const MAX_FUTURE_SKEW_MS = 30_000;
/** Maximum age of an incoming GPS fix before rejection as stale. */
export const MAX_STALE_AGE_MS = 120_000;
/** Interval between sampled MongoDB trail writes. */
export const SAMPLE_PERSIST_INTERVAL_MS = 30_000;
/** Short cache TTL for `(rideId -> { driverId, status })` ownership lookups. */
export const OWNERSHIP_CACHE_TTL_MS = 10_000;

/** Builds the Redis key storing the latest live GPS fix for `rideId`. */
export function locationRedisKey(rideId: string): string {
  return `ride:${rideId}:loc`;
}

/** Creates the Redis-backed `LocationHotStore` keeping hot GPS telemetry out of MongoDB `rides`. */
export function createRedisLocationStore(
  redisOrGetter: RedisLocationClient | (() => RedisLocationClient),
): LocationHotStore {
  const getClient = typeof redisOrGetter === 'function' ? redisOrGetter : () => redisOrGetter;
  return {
    async setLatest(rideId, location, ttlSeconds) {
      await getClient().set(locationRedisKey(rideId), JSON.stringify(location), 'EX', ttlSeconds);
    },

    async getLatest(rideId) {
      const raw = await getClient().get(locationRedisKey(rideId));
      if (!raw) return null;
      try {
        return JSON.parse(raw) as SanitizedRideLocation;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Creates the high-throughput driver GPS ingestion service enforcing ownership, payload bounds,
 * anti-flood throttling, out-of-order rejection, Redis hot storage, and 30s sampled persistence.
 */
export function createLocationIngestionService(
  deps: LocationIngestionDependencies,
): LocationIngestionService {
  const { hotStore, onSample } = deps;
  const lookupOwnership = deps.lookupRideOwnership ?? lookupRideOwnership;
  const clock = deps.clock ?? systemClock;
  const minIntervalMs = deps.minIntervalMs ?? MIN_LOCATION_INTERVAL_MS;
  const sampleIntervalMs = deps.sampleIntervalMs ?? SAMPLE_PERSIST_INTERVAL_MS;
  const ownershipCacheTtlMs = deps.ownershipCacheTtlMs ?? OWNERSHIP_CACHE_TTL_MS;

  const ownershipCache = new Map<string, { info: RideOwnershipInfo | null; expiresAt: number }>();
  const lastAcceptedByRide = new Map<string, { receivedMs: number; ts: number }>();
  const lastSampledByRide = new Map<string, number>();

  async function getOwnership(rideId: string, nowMs: number): Promise<RideOwnershipInfo | null> {
    const cached = ownershipCache.get(rideId);
    if (cached && cached.expiresAt > nowMs) return cached.info;
    const info = await lookupOwnership(rideId);
    ownershipCache.set(rideId, { info, expiresAt: nowMs + ownershipCacheTtlMs });
    return info;
  }

  return {
    async ingest({ userId, role, rawPayload }) {
      if (role !== 'driver') {
        return { accepted: false, reason: 'forbidden_role' };
      }

      const parsed = driverLocationPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        return { accepted: false, reason: 'invalid_payload' };
      }
      const data = parsed.data;
      const now = clock.now();
      const nowMs = now.getTime();

      if (data.ts > nowMs + MAX_FUTURE_SKEW_MS) {
        return { accepted: false, reason: 'future_timestamp' };
      }
      if (data.ts < nowMs - MAX_STALE_AGE_MS) {
        return { accepted: false, reason: 'stale_timestamp' };
      }

      const ownership = await getOwnership(data.ride_id, nowMs);
      if (!ownership) {
        return { accepted: false, reason: 'ride_not_found' };
      }
      if (ownership.driverId !== userId) {
        return { accepted: false, reason: 'not_ride_owner' };
      }
      if (ownership.status !== 'started') {
        return { accepted: false, reason: 'ride_not_started' };
      }

      const prev = lastAcceptedByRide.get(data.ride_id);
      if (prev) {
        if (data.ts <= prev.ts) {
          return { accepted: false, reason: 'out_of_order' };
        }
        if (nowMs - prev.receivedMs < minIntervalMs) {
          return { accepted: false, reason: 'throttled' };
        }
      }

      const location: SanitizedRideLocation = {
        rideId: data.ride_id,
        lat: data.lat,
        lng: data.lng,
        speed: data.speed,
        bearing: data.bearing,
        ts: data.ts,
        receivedAt: now.toISOString(),
      };

      lastAcceptedByRide.set(data.ride_id, { receivedMs: nowMs, ts: data.ts });
      await hotStore.setLatest(data.ride_id, location, LOCATION_REDIS_TTL_SECONDS);

      const lastSampleMs = lastSampledByRide.get(data.ride_id);
      const shouldPersistSample =
        lastSampleMs === undefined || nowMs - lastSampleMs >= sampleIntervalMs;
      if (shouldPersistSample) {
        lastSampledByRide.set(data.ride_id, nowMs);
        if (onSample) {
          await onSample(location, userId);
        }
      }

      return { accepted: true, location, shouldPersistSample };
    },

    clearRideState(rideId) {
      ownershipCache.delete(rideId);
      lastAcceptedByRide.delete(rideId);
      lastSampledByRide.delete(rideId);
    },
  };
}
