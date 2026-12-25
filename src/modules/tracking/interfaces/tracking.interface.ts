import type { BookingDocument } from '@/modules/bookings/index.js';
import type { BookingStatus, RideStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type {
  RideTrackingPoint,
  RideTrackingPointDocument,
} from '../models/tracking-point.model.js';

/** Live ETA computation output returned by `calculateRemainingEta` / `estimateEtaBetweenPoints`. */
export interface EtaEstimate {
  distanceMeters: number;
  speedUsedMps: number;
  etaSeconds: number;
  etaMinutes: number;
}

/** Validated, bounded GPS fix written to the Redis hot store and optional sampled trail. */
export interface SanitizedRideLocation {
  rideId: string;
  lat: number;
  lng: number;
  speed: number;
  bearing: number;
  ts: number;
  receivedAt: string;
}

/** Rejection codes emitted when an incoming GPS update violates validation, auth, or throttle bounds. */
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

/** Result returned by `LocationIngestionService.ingest`. */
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

/** Cached ride ownership and status snapshot used during high-frequency GPS ingestion. */
export interface RideOwnershipInfo {
  driverId: string;
  status: string;
}

/** Hot Redis store holding only the latest live GPS location per active ride. */
export interface LocationHotStore {
  setLatest(rideId: string, location: SanitizedRideLocation, ttlSeconds: number): Promise<void>;
  getLatest(rideId: string): Promise<SanitizedRideLocation | null>;
}

/** Minimal Redis client contract required by `createRedisLocationStore`. */
export type RedisLocationClient = {
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
};

/** Dependencies injected into `createLocationIngestionService`. */
export interface LocationIngestionDependencies {
  hotStore: LocationHotStore;
  lookupRideOwnership?: (rideId: string) => Promise<RideOwnershipInfo | null>;
  onSample?: (location: SanitizedRideLocation, driverId: string) => Promise<void> | void;
  clock?: Clock;
  minIntervalMs?: number;
  sampleIntervalMs?: number;
  ownershipCacheTtlMs?: number;
}

/** High-throughput driver GPS ingestion service guarding hot Redis location state. */
export interface LocationIngestionService {
  ingest(input: {
    userId: string;
    role: string;
    rawPayload: unknown;
  }): Promise<IngestLocationResult>;
  clearRideState(rideId: string): void;
}

/** Socket.IO `ride:{id}` room authorization outcome. */
export type RoomAuthResult =
  | { allowed: true; rideId: string }
  | { allowed: false; reason: 'invalid_ride_id' | 'not_authorized' };

/** HTTP `GET /bookings/:id/tracking` live location snapshot. */
export interface BookingTrackingView {
  bookingId: string;
  rideId: string;
  bookingStatus: BookingStatus;
  location: {
    lat: number;
    lng: number;
    speed: number;
    bearing: number;
    ts: number;
    receivedAt: string;
    ageMs: number;
  } | null;
}

/** Persistence boundary for tracking authorization lookups. */
export interface TrackingAuthStore {
  findRideDriverAndStatus(rideId: string): Promise<{ driverId: string; status: RideStatus } | null>;
  hasTrackablePassengerBooking(rideId: string, passengerId: string): Promise<boolean>;
  findOwnedBooking(
    passengerId: string,
    bookingId: string,
  ): Promise<Pick<BookingDocument, '_id' | 'rideId' | 'passengerId' | 'status'> | null>;
}

/** Dependencies injected into `createTrackingAuthService`. */
export interface TrackingAuthDependencies {
  hotStore: Pick<LocationHotStore, 'getLatest'>;
  store?: TrackingAuthStore;
  clock?: Clock;
}

/** Service authorizing Socket.IO tracking room joins and HTTP passenger tracking snapshots. */
export interface TrackingAuthService {
  authorizeRideRoomJoin(input: {
    userId: string;
    role: string;
    rideId: string;
  }): Promise<RoomAuthResult>;
  getBookingTracking(input: {
    passengerId: string;
    bookingId: string;
  }): Promise<BookingTrackingView>;
}

/** Persistence boundary for sampled historical GPS trail points (`rideTrackingPoints`). */
export interface TrackingPersistenceStore {
  insertPoint(point: RideTrackingPoint): Promise<void>;
  listRecentByRide(rideId: string, limit: number): Promise<RideTrackingPointDocument[]>;
}

/** Service recording sampled GPS trail points and reading recent bounded trails. */
export interface TrackingPersistenceService {
  recordSample(location: SanitizedRideLocation, driverId: string): Promise<void>;
  getRecentTrail(rideId: string, limit?: number): Promise<RideTrackingPointDocument[]>;
}
