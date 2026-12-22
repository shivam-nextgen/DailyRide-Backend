import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { CapacityReservationStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import {
  CapacityReservationModel,
  RideCapacitySegmentModel,
  type CapacityReservationDocument,
  type RideCapacitySegmentDocument,
} from './capacity.model.js';
import {
  findOverlappingSegmentIndexes,
  generateCapacityBins,
  MAX_BINS_PER_RIDE,
  type CapacityBinSpec,
} from './segment-bins.js';

const DUPLICATE_KEY = 11000;
export const DEFAULT_EXPIRY_BATCH_SIZE = 100;
export const MAX_EXPIRY_BATCH_SIZE = 500;

export type ReleaseOutcome = 'released' | 'already_released' | 'not_found' | 'status_mismatch';

export interface CapacityReservationView {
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

export interface InitializeRideSegmentsInput {
  rideId: string;
  distanceMeters: number;
  capacity: number;
  binSizeMeters?: number | undefined;
  session?: ClientSession | undefined;
}

export interface InitializeRideSegmentsResult {
  created: boolean;
  binCount: number;
}

export interface ReserveSegmentsInput {
  rideId: string;
  bookingId: string;
  passengerId: string;
  seats: number;
  pickupFraction: number;
  dropFraction: number;
  session?: ClientSession | undefined;
}

export interface ReserveSegmentsResult {
  reservation: CapacityReservationView;
  segmentIndexes: number[];
  replayed: boolean;
}

export interface ConfirmReservationInput {
  bookingId: string;
  session?: ClientSession | undefined;
}

export interface ConfirmReservationResult {
  reservation: CapacityReservationView;
  confirmed: boolean;
  alreadyConfirmed: boolean;
}

export interface ReleaseReservationInput {
  bookingId: string;
  allowedStatuses?: readonly CapacityReservationStatus[] | undefined;
  session?: ClientSession | undefined;
}

export interface ReleaseReservationResult {
  outcome: ReleaseOutcome;
  released: boolean;
  alreadyReleased: boolean;
  reservation: CapacityReservationView | null;
}

export interface ReleaseExpiredHoldsInput {
  bookingIds: readonly string[];
  maxBatchSize?: number | undefined;
  session?: ClientSession | undefined;
}

export interface ReleaseExpiredHoldsResult {
  releasedBookingIds: string[];
  skippedBookingIds: string[];
  failed: { bookingId: string; reason: string }[];
}

export interface CapacityStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  listSegments(rideId: string, session?: ClientSession): Promise<RideCapacitySegmentDocument[]>;
  listSegmentsByRideIds(
    rideIds: readonly string[],
    session?: ClientSession,
  ): Promise<RideCapacitySegmentDocument[]>;
  insertSegments(
    rideId: string,
    bins: readonly CapacityBinSpec[],
    session: ClientSession,
  ): Promise<void>;
  decrementSegmentSeats(input: {
    rideId: string;
    segmentIndex: number;
    seats: number;
    session: ClientSession;
  }): Promise<boolean>;
  incrementSegmentSeats(input: {
    rideId: string;
    segmentIndex: number;
    seats: number;
    session: ClientSession;
  }): Promise<boolean>;
  findReservationByBookingId(
    bookingId: string,
    session?: ClientSession,
  ): Promise<CapacityReservationDocument | null>;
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
  transitionReservationStatus(input: {
    bookingId: string;
    fromStatuses: readonly CapacityReservationStatus[];
    toStatus: CapacityReservationStatus;
    releasedAt?: Date | undefined;
    session: ClientSession;
  }): Promise<CapacityReservationDocument | null>;
}

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function assertPositiveSeats(seats: number): void {
  if (!Number.isSafeInteger(seats) || seats < 1) {
    throw new AppError('VALIDATION_ERROR', 'seats must be a positive integer');
  }
}

function assertValidFractions(pickupFraction: number, dropFraction: number): void {
  if (
    !Number.isFinite(pickupFraction) ||
    !Number.isFinite(dropFraction) ||
    pickupFraction < 0 ||
    dropFraction > 1 ||
    pickupFraction >= dropFraction
  ) {
    throw new AppError('VALIDATION_ERROR', 'Expected 0 <= pickupFraction < dropFraction <= 1');
  }
}

function sameIndexes(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toView(doc: CapacityReservationDocument): CapacityReservationView {
  return {
    id: doc._id.toHexString(),
    rideId: doc.rideId.toHexString(),
    bookingId: doc.bookingId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    seats: doc.seats,
    segmentIndexes: [...doc.segmentIndexes],
    status: doc.status,
    releasedAt: doc.releasedAt ? doc.releasedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const defaultCapacityStore: CapacityStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async listSegments(rideId, session) {
    return RideCapacitySegmentModel.find({ rideId: new Types.ObjectId(rideId) })
      .sort({ segmentIndex: 1 })
      .limit(MAX_BINS_PER_RIDE)
      .session(session ?? null)
      .lean<RideCapacitySegmentDocument[]>()
      .exec();
  },

  async listSegmentsByRideIds(rideIds, session) {
    if (rideIds.length === 0) return [];
    const objectIds = rideIds.map((id) => new Types.ObjectId(id));
    return RideCapacitySegmentModel.find({ rideId: { $in: objectIds } })
      .sort({ rideId: 1, segmentIndex: 1 })
      .limit(objectIds.length * MAX_BINS_PER_RIDE)
      .session(session ?? null)
      .lean<RideCapacitySegmentDocument[]>()
      .exec();
  },

  async insertSegments(rideId, bins, session) {
    const rideObjectId = new Types.ObjectId(rideId);
    const docs = bins.map((bin) => ({
      rideId: rideObjectId,
      segmentIndex: bin.segmentIndex,
      startFraction: bin.startFraction,
      endFraction: bin.endFraction,
      capacity: bin.capacity,
      occupiedSeats: bin.occupiedSeats,
      availableSeats: bin.availableSeats,
    }));
    await RideCapacitySegmentModel.insertMany(docs, { ordered: true, session });
  },

  async decrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
    const updated = await RideCapacitySegmentModel.findOneAndUpdate(
      {
        rideId: new Types.ObjectId(rideId),
        segmentIndex,
        availableSeats: { $gte: seats },
      },
      {
        $inc: {
          occupiedSeats: seats,
          availableSeats: -seats,
        },
      },
      { session, returnDocument: 'after' },
    )
      .lean<RideCapacitySegmentDocument>()
      .exec();
    return updated !== null;
  },

  async incrementSegmentSeats({ rideId, segmentIndex, seats, session }) {
    const updated = await RideCapacitySegmentModel.findOneAndUpdate(
      {
        rideId: new Types.ObjectId(rideId),
        segmentIndex,
        occupiedSeats: { $gte: seats },
      },
      {
        $inc: {
          occupiedSeats: -seats,
          availableSeats: seats,
        },
      },
      { session, returnDocument: 'after' },
    )
      .lean<RideCapacitySegmentDocument>()
      .exec();
    return updated !== null;
  },

  async findReservationByBookingId(bookingId, session) {
    return CapacityReservationModel.findOne({ bookingId: new Types.ObjectId(bookingId) })
      .session(session ?? null)
      .lean<CapacityReservationDocument>()
      .exec();
  },

  async createReservation(input, session) {
    const [created] = await CapacityReservationModel.create(
      [
        {
          rideId: new Types.ObjectId(input.rideId),
          bookingId: new Types.ObjectId(input.bookingId),
          passengerId: new Types.ObjectId(input.passengerId),
          seats: input.seats,
          segmentIndexes: input.segmentIndexes,
          status: input.status,
        },
      ],
      { session },
    );
    if (!created) {
      throw new AppError('INTERNAL_ERROR', 'Failed to persist capacity reservation');
    }
    return created.toObject() as unknown as CapacityReservationDocument;
  },

  async transitionReservationStatus({ bookingId, fromStatuses, toStatus, releasedAt, session }) {
    const setFields: Record<string, unknown> = { status: toStatus };
    if (releasedAt) setFields['releasedAt'] = releasedAt;
    return CapacityReservationModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: { $in: [...fromStatuses] },
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<CapacityReservationDocument>()
      .exec();
  },
};

export interface CapacityServiceDependencies {
  store?: CapacityStore;
  clock?: Clock;
}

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
  /**
   * Releases a bounded batch of expired `held` reservations without touching `confirmed` ones.
   */
  releaseExpiredHolds(input: ReleaseExpiredHoldsInput): Promise<ReleaseExpiredHoldsResult>;
}

const DEFAULT_RELEASABLE_STATUSES: readonly CapacityReservationStatus[] = ['held', 'confirmed'];
const HOLD_ONLY_STATUSES: readonly CapacityReservationStatus[] = ['held'];

export function createCapacityService(deps: CapacityServiceDependencies = {}): CapacityService {
  const store = deps.store ?? defaultCapacityStore;
  const clock = deps.clock ?? systemClock;

  function matchesReservation(
    existing: CapacityReservationDocument,
    input: ReserveSegmentsInput,
    segmentIndexes: readonly number[],
  ): boolean {
    return (
      existing.rideId.toHexString() === input.rideId &&
      existing.passengerId.toHexString() === input.passengerId &&
      existing.seats === input.seats &&
      sameIndexes(existing.segmentIndexes, segmentIndexes)
    );
  }

  function assertContiguousBins(segments: readonly RideCapacitySegmentDocument[]): void {
    if (segments.length === 0) {
      throw new AppError('CONFLICT', 'Ride capacity segments have not been initialized');
    }
    for (let i = 0; i < segments.length; i += 1) {
      if (segments[i]?.segmentIndex !== i) {
        throw new AppError('CONFLICT', 'Ride capacity segments are incomplete or corrupted');
      }
    }
  }

  const service: CapacityService = {
    async initializeRideSegments(input) {
      assertObjectId(input.rideId, 'rideId');
      let bins: CapacityBinSpec[];
      try {
        bins = generateCapacityBins(input.distanceMeters, input.capacity, {
          ...(input.binSizeMeters === undefined ? {} : { binSizeMeters: input.binSizeMeters }),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid capacity bin parameters';
        throw new AppError('VALIDATION_ERROR', message, { cause: error });
      }

      try {
        return await store.runInTransaction(async (session) => {
          const existing = await store.listSegments(input.rideId, session);
          if (existing.length > 0) {
            assertContiguousBins(existing);
            const capacityMatches = existing.every((seg) => seg.capacity === input.capacity);
            if (existing.length !== bins.length || !capacityMatches) {
              throw new AppError(
                'CONFLICT',
                'Ride capacity segments already exist with different configuration',
              );
            }
            return { created: false, binCount: existing.length };
          }

          await store.insertSegments(input.rideId, bins, session);
          return { created: true, binCount: bins.length };
        }, input.session);
      } catch (error) {
        // Concurrent initializer outside caller transaction may win the unique index insert.
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await store.listSegments(input.rideId);
          assertContiguousBins(existing);
          const capacityMatches = existing.every((seg) => seg.capacity === input.capacity);
          if (existing.length !== bins.length || !capacityMatches) {
            throw new AppError(
              'CONFLICT',
              'Ride capacity segments already exist with different configuration',
            );
          }
          return { created: false, binCount: existing.length };
        }
        throw error;
      }
    },

    async getSegments(rideId, session) {
      assertObjectId(rideId, 'rideId');
      return store.listSegments(rideId, session);
    },

    async getSegmentsByRideIds(rideIds, session) {
      const uniqueIds = [...new Set(rideIds)];
      if (uniqueIds.length === 0) return new Map();
      for (const rideId of uniqueIds) assertObjectId(rideId, 'rideId');
      const docs = await store.listSegmentsByRideIds(uniqueIds, session);
      const byRide = new Map<string, RideCapacitySegmentDocument[]>();
      for (const doc of docs) {
        const key = doc.rideId.toHexString();
        const bucket = byRide.get(key);
        if (bucket) {
          bucket.push(doc);
        } else {
          byRide.set(key, [doc]);
        }
      }
      for (const bucket of byRide.values()) {
        bucket.sort((a, b) => a.segmentIndex - b.segmentIndex);
      }
      return byRide;
    },

    async reserveSegments(input) {
      assertObjectId(input.rideId, 'rideId');
      assertObjectId(input.bookingId, 'bookingId');
      assertObjectId(input.passengerId, 'passengerId');
      assertPositiveSeats(input.seats);
      assertValidFractions(input.pickupFraction, input.dropFraction);

      try {
        return await store.runInTransaction(async (session) => {
          const segments = await store.listSegments(input.rideId, session);
          assertContiguousBins(segments);
          const segmentIndexes = findOverlappingSegmentIndexes(
            segments.length,
            input.pickupFraction,
            input.dropFraction,
          );

          const existing = await store.findReservationByBookingId(input.bookingId, session);
          if (existing) {
            if (existing.status === 'released') {
              throw new AppError(
                'CONFLICT',
                'Capacity reservation for this booking was already released',
              );
            }
            if (!matchesReservation(existing, input, segmentIndexes)) {
              throw new AppError(
                'CONFLICT',
                'Capacity reservation for this booking already exists with different parameters',
              );
            }
            return {
              reservation: toView(existing),
              segmentIndexes: [...existing.segmentIndexes],
              replayed: true,
            };
          }

          // Update bins in deterministic ascending index order to minimize lock-order contention.
          for (const segmentIndex of segmentIndexes) {
            const decremented = await store.decrementSegmentSeats({
              rideId: input.rideId,
              segmentIndex,
              seats: input.seats,
              session,
            });
            if (!decremented) {
              throw new AppError(
                'SEGMENT_CAPACITY_UNAVAILABLE',
                'Not enough seats available on one or more route segments',
              );
            }
          }

          const created = await store.createReservation(
            {
              rideId: input.rideId,
              bookingId: input.bookingId,
              passengerId: input.passengerId,
              seats: input.seats,
              segmentIndexes,
              status: 'held',
            },
            session,
          );

          return {
            reservation: toView(created),
            segmentIndexes,
            replayed: false,
          };
        }, input.session);
      } catch (error) {
        // Concurrent identical booking retry winning the bookingId unique index.
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await store.findReservationByBookingId(input.bookingId);
          if (existing && existing.status !== 'released') {
            const segments = await store.listSegments(input.rideId);
            assertContiguousBins(segments);
            const expectedIndexes = findOverlappingSegmentIndexes(
              segments.length,
              input.pickupFraction,
              input.dropFraction,
            );
            if (!matchesReservation(existing, input, expectedIndexes)) {
              throw new AppError(
                'CONFLICT',
                'Capacity reservation for this booking already exists with different parameters',
              );
            }
            return {
              reservation: toView(existing),
              segmentIndexes: [...existing.segmentIndexes],
              replayed: true,
            };
          }
          throw new AppError('CONFLICT', 'Capacity reservation conflict for this booking', {
            cause: error,
          });
        }
        throw error;
      }
    },

    async confirmReservation(input) {
      assertObjectId(input.bookingId, 'bookingId');

      return store.runInTransaction(async (session) => {
        const confirmed = await store.transitionReservationStatus({
          bookingId: input.bookingId,
          fromStatuses: HOLD_ONLY_STATUSES,
          toStatus: 'confirmed',
          session,
        });
        if (confirmed) {
          return {
            reservation: toView(confirmed),
            confirmed: true,
            alreadyConfirmed: false,
          };
        }

        const existing = await store.findReservationByBookingId(input.bookingId, session);
        if (!existing) {
          throw new AppError('NOT_FOUND', 'Capacity reservation not found');
        }
        if (existing.status === 'confirmed') {
          return {
            reservation: toView(existing),
            confirmed: false,
            alreadyConfirmed: true,
          };
        }
        throw new AppError('CONFLICT', 'Cannot confirm a released capacity reservation');
      }, input.session);
    },

    async releaseReservation(input) {
      assertObjectId(input.bookingId, 'bookingId');
      const allowedStatuses = input.allowedStatuses ?? DEFAULT_RELEASABLE_STATUSES;
      const now = clock.now();

      return store.runInTransaction(async (session) => {
        const released = await store.transitionReservationStatus({
          bookingId: input.bookingId,
          fromStatuses: allowedStatuses,
          toStatus: 'released',
          releasedAt: now,
          session,
        });

        if (!released) {
          const existing = await store.findReservationByBookingId(input.bookingId, session);
          if (!existing) {
            return {
              outcome: 'not_found',
              released: false,
              alreadyReleased: false,
              reservation: null,
            };
          }
          if (existing.status === 'released') {
            return {
              outcome: 'already_released',
              released: false,
              alreadyReleased: true,
              reservation: toView(existing),
            };
          }
          return {
            outcome: 'status_mismatch',
            released: false,
            alreadyReleased: false,
            reservation: toView(existing),
          };
        }

        const sortedIndexes = [...released.segmentIndexes].sort((a, b) => a - b);
        for (const segmentIndex of sortedIndexes) {
          const incremented = await store.incrementSegmentSeats({
            rideId: released.rideId.toHexString(),
            segmentIndex,
            seats: released.seats,
            session,
          });
          if (!incremented) {
            throw new AppError(
              'CONFLICT',
              'Capacity segment invariant violation while releasing reservation',
            );
          }
        }

        return {
          outcome: 'released',
          released: true,
          alreadyReleased: false,
          reservation: toView(released),
        };
      }, input.session);
    },

    async releaseExpiredHolds(input) {
      const maxBatchSize = Math.min(
        MAX_EXPIRY_BATCH_SIZE,
        Math.max(1, input.maxBatchSize ?? DEFAULT_EXPIRY_BATCH_SIZE),
      );
      const uniqueIds = [...new Set(input.bookingIds)].slice(0, maxBatchSize);

      const releasedBookingIds: string[] = [];
      const skippedBookingIds: string[] = [];
      const failed: { bookingId: string; reason: string }[] = [];

      for (const bookingId of uniqueIds) {
        try {
          const result = await service.releaseReservation({
            bookingId,
            allowedStatuses: HOLD_ONLY_STATUSES,
            ...(input.session ? { session: input.session } : {}),
          });
          if (result.released) {
            releasedBookingIds.push(bookingId);
          } else {
            skippedBookingIds.push(bookingId);
          }
        } catch (error) {
          failed.push({
            bookingId,
            reason: error instanceof Error ? error.message : 'Unexpected release error',
          });
        }
      }

      return { releasedBookingIds, skippedBookingIds, failed };
    },
  };

  return service;
}
