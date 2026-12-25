import { z } from 'zod';
import { Types } from 'mongoose';
import { systemClock, type Clock } from '../../utils/date.js';
import { RideModel } from '@/modules/rides/index.js';

/** Redis TTL for hot latest driver location (`ride:{rideId}:loc`). */
export const LOCATION_REDIS_TTL_SECONDS = 120;
/** Minimum interval between accepted updates per ride (prevents GPS event flooding). */
export const MIN_LOCATION_INTERVAL_MS = 1_000;
/** Maximum allowed clock skew into the future for device timestamps. */
export const MAX_FUTURE_SKEW_MS = 30_000;
/** Maximum age of an incoming GPS fix before it is rejected as stale. */
export const MAX_STALE_AGE_MS = 120_000;
/** Sampled MongoDB persistence cadence (architecture doc section 5.12). */
export const SAMPLE_PERSIST_INTERVAL_MS = 30_000;
/** Maximum plausible road speed (m/s, ~216 km/h) to filter impossible GPS spikes. */
export const MAX_SPEED_MPS = 60;
/** Short TTL for cached `(rideId -> { driverId, status })` ownership lookups. */
export const OWNERSHIP_CACHE_TTL_MS = 10_000;

export const driverLocationPayloadSchema = z
  .object({
    ride_id: z.string().refine((v) => Types.ObjectId.isValid(v), 'Invalid ride_id'),
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    speed: z.number().finite().min(0).max(MAX_SPEED_MPS),
    bearing: z.number().finite().min(0).max(360),
    ts: z.number().int().finite().positive(),
  })
  .strict();

export type DriverLocationPayload = z.output<typeof driverLocationPayloadSchema>;

export interface SanitizedRideLocation {
  rideId: string;
  lat: number;
  lng: number;
  speed: number;
  bearing: number;
  ts: number;
  receivedAt: string;
}

export type IngestionRejectionReason =
  | 'invalid_payload'
  | 'forbidden_role'
  | 'ride_not_found'
  | 'not_ride_owner'
  | 'ride_not_started'
  | 'future_timestamp'
  | 'stale_timestamp'
  | 'throttled'
  | 'out_of_order';

export type IngestLocationResult =
  | {
      accepted: true;
      location: SanitizedRideLocation;
      shouldPersistSample: boolean;
    }
  | {
      accepted: false;
      reason: IngestionRejectionReason;
    };

export interface RideOwnershipInfo {
  driverId: string;
  status: string;
}

export interface LocationHotStore {
  setLatest(rideId: string, location: SanitizedRideLocation, ttlSeconds: number): Promise<void>;
  getLatest(rideId: string): Promise<SanitizedRideLocation | null>;
}

export function locationRedisKey(rideId: string): string {
  return `ride:${rideId}:loc`;
}

type RedisLocationClient = {
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
};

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

export interface LocationIngestionDependencies {
  hotStore: LocationHotStore;
  lookupRideOwnership?: (rideId: string) => Promise<RideOwnershipInfo | null>;
  onSample?: (location: SanitizedRideLocation, driverId: string) => Promise<void> | void;
  clock?: Clock;
  minIntervalMs?: number;
  sampleIntervalMs?: number;
  ownershipCacheTtlMs?: number;
}

export interface LocationIngestionService {
  ingest(input: {
    userId: string;
    role: string;
    rawPayload: unknown;
  }): Promise<IngestLocationResult>;
  clearRideState(rideId: string): void;
}

const defaultLookupRideOwnership = async (rideId: string): Promise<RideOwnershipInfo | null> => {
  const doc = await RideModel.findById(rideId)
    .select({ driverId: 1, status: 1 })
    .lean<{ driverId: Types.ObjectId; status: string }>()
    .exec();
  if (!doc) return null;
  return { driverId: doc.driverId.toHexString(), status: doc.status };
};

/**
 * High-throughput driver GPS location ingestion service (G03).
 *
 * Keeps hot state out of core `rides` documents: validates ownership (short TTL cache),
 * enforces coordinate/speed/bearing/timestamp bounds, throttles floods per ride, rejects
 * stale/out-of-order packets, writes latest state to Redis with TTL, and flags sampled
 * points (default every 30s) for persistence in `rideTrackingPoints` (G05).
 */
export function createLocationIngestionService(
  deps: LocationIngestionDependencies,
): LocationIngestionService {
  const { hotStore, onSample } = deps;
  const lookupOwnership = deps.lookupRideOwnership ?? defaultLookupRideOwnership;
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
