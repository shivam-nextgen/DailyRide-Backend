import type { ClientSession } from 'mongoose';
import type { Clock } from '@/utils/date.js';
import type { CapacityReservationStatus } from '@/types/enums.js';
import type { CapacityBinSpec } from '../helpers/segment-bins.helper.js';
import type {
  CapacityReservationDocument,
  RideCapacitySegmentDocument,
} from '../models/capacity.model.js';

/** Outcome discriminator returned by `CapacityService.releaseReservation`. */
export type ReleaseOutcome = 'released' | 'already_released' | 'not_found' | 'status_mismatch';

/** Public capacity reservation representation returned by capacity service operations. */
export interface CapacityReservationDto {
  id: string;
  rideId: string;
  bookingId: string;
  passengerId: string;
  seats: number;
  segmentIndexes: number[];
  status: CapacityReservationStatus;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Backwards-compatible alias for `CapacityReservationDto`. */
export type CapacityReservationView = CapacityReservationDto;

/** Input payload for initializing contiguous route capacity bins for a ride. */
export interface InitializeRideSegmentsInput {
  rideId: string;
  distanceMeters: number;
  capacity: number;
  binSizeMeters?: number | undefined;
  session?: ClientSession | undefined;
}

/** Result returned by `CapacityService.initializeRideSegments`. */
export interface InitializeRideSegmentsResult {
  created: boolean;
  binCount: number;
}

/** Input payload for reserving passenger seats across overlapping route segments. */
export interface ReserveSegmentsInput {
  rideId: string;
  bookingId: string;
  passengerId: string;
  seats: number;
  pickupFraction: number;
  dropFraction: number;
  session?: ClientSession | undefined;
}

/** Result returned by `CapacityService.reserveSegments`. */
export interface ReserveSegmentsResult {
  reservation: CapacityReservationDto;
  segmentIndexes: number[];
  replayed: boolean;
}

/** Input payload for confirming a `held` capacity reservation. */
export interface ConfirmReservationInput {
  bookingId: string;
  session?: ClientSession | undefined;
}

/** Result returned by `CapacityService.confirmReservation`. */
export interface ConfirmReservationResult {
  reservation: CapacityReservationDto;
  confirmed: boolean;
  alreadyConfirmed: boolean;
}

/** Input payload for releasing a `held` or `confirmed` capacity reservation. */
export interface ReleaseReservationInput {
  bookingId: string;
  allowedStatuses?: readonly CapacityReservationStatus[] | undefined;
  session?: ClientSession | undefined;
}

/** Result returned by `CapacityService.releaseReservation`. */
export interface ReleaseReservationResult {
  outcome: ReleaseOutcome;
  released: boolean;
  alreadyReleased: boolean;
  reservation: CapacityReservationDto | null;
}

/** Input payload for batch-releasing expired capacity holds. */
export interface ReleaseExpiredHoldsInput {
  bookingIds: readonly string[];
  maxBatchSize?: number | undefined;
  session?: ClientSession | undefined;
}

/** Result returned by `CapacityService.releaseExpiredHolds`. */
export interface ReleaseExpiredHoldsResult {
  releasedBookingIds: string[];
  skippedBookingIds: string[];
  failed: { bookingId: string; reason: string }[];
}

/** Persistence abstraction for segment bin inventory and per-booking capacity reservations. */
export interface CapacityRepository {
  /** Executes `work` inside a MongoDB transaction, joining `session` if supplied. */
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  /** Lists all segment bins for a ride ordered by `segmentIndex`. */
  listSegments(rideId: string, session?: ClientSession): Promise<RideCapacitySegmentDocument[]>;
  /** Lists segment bins for multiple rides ordered by `rideId` and `segmentIndex`. */
  listSegmentsByRideIds(
    rideIds: readonly string[],
    session?: ClientSession,
  ): Promise<RideCapacitySegmentDocument[]>;
  /** Inserts the full ordered array of segment bins for a ride. */
  insertSegments(
    rideId: string,
    bins: readonly CapacityBinSpec[],
    session: ClientSession,
  ): Promise<void>;
  /** Atomically decrements `availableSeats` on one bin only when `availableSeats >= seats`. */
  decrementSegmentSeats(input: {
    rideId: string;
    segmentIndex: number;
    seats: number;
    session: ClientSession;
  }): Promise<boolean>;
  /** Atomically restores `seats` on one bin only when `occupiedSeats >= seats`. */
  incrementSegmentSeats(input: {
    rideId: string;
    segmentIndex: number;
    seats: number;
    session: ClientSession;
  }): Promise<boolean>;
  /** Fetches the capacity reservation document associated with `bookingId`. */
  findReservationByBookingId(
    bookingId: string,
    session?: ClientSession,
  ): Promise<CapacityReservationDocument | null>;
  /** Persists a new capacity reservation inside the active transaction. */
  createReservation(
    input: {
      rideId: string;
      bookingId: string;
      passengerId: string;
      seats: number;
      segmentIndexes: number[];
      status: CapacityReservationStatus;
    },
    session: ClientSession,
  ): Promise<CapacityReservationDocument>;
  /** Atomically transitions a reservation status when matching `fromStatuses`. */
  transitionReservationStatus(input: {
    bookingId: string;
    fromStatuses: readonly CapacityReservationStatus[];
    toStatus: CapacityReservationStatus;
    releasedAt?: Date | undefined;
    session: ClientSession;
  }): Promise<CapacityReservationDocument | null>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type CapacityStore = CapacityRepository;

/** Dependencies accepted by `createCapacityService`. */
export interface CapacityServiceDependencies {
  repository?: CapacityRepository;
  store?: CapacityRepository;
  clock?: Clock;
}

/** Domain service governing segment-level capacity initialization, reservation, and release. */
export interface CapacityService {
  /** Idempotently creates contiguous route-distance capacity bins for a ride. */
  initializeRideSegments(input: InitializeRideSegmentsInput): Promise<InitializeRideSegmentsResult>;
  /** Loads all capacity bins for a ride sorted ascending by `segmentIndex`. */
  getSegments(rideId: string, session?: ClientSession): Promise<RideCapacitySegmentDocument[]>;
  /**
   * Batched lookup of capacity bins for multiple rides (prevents N+1 queries in search projection).
   * Capped to `MAX_BINS_PER_RIDE` per unique ride ID.
   */
  getSegmentsByRideIds(
    rideIds: readonly string[],
    session?: ClientSession,
  ): Promise<Map<string, RideCapacitySegmentDocument[]>>;
  /**
   * Atomically reserves seats on every overlapping bin inside a transaction.
   * If any overlapping bin lacks seats, every bin update is rolled back and
   * `SEGMENT_CAPACITY_UNAVAILABLE` (409) is thrown.
   */
  reserveSegments(input: ReserveSegmentsInput): Promise<ReserveSegmentsResult>;
  /** Transitions a `held` reservation to `confirmed` (idempotent if already `confirmed`). */
  confirmReservation(input: ConfirmReservationInput): Promise<ConfirmReservationResult>;
  /**
   * Atomically transitions a reservation to `released` and restores the exact saved
   * `segmentIndexes`. Safe to call repeatedly — never double-releases seats.
   */
  releaseReservation(input: ReleaseReservationInput): Promise<ReleaseReservationResult>;
  /** Releases a bounded batch of expired `held` reservations without touching `confirmed` ones. */
  releaseExpiredHolds(input: ReleaseExpiredHoldsInput): Promise<ReleaseExpiredHoldsResult>;
}
