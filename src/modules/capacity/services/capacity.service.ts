import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { CapacityReservationStatus } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import {
  findOverlappingSegmentIndexes,
  generateCapacityBins,
  type CapacityBinSpec,
} from '../helpers/segment-bins.helper.js';
import type {
  CapacityReservationDto,
  CapacityService,
  CapacityServiceDependencies,
  ReserveSegmentsInput,
} from '../interfaces/capacity.interface.js';
import type {
  CapacityReservationDocument,
  RideCapacitySegmentDocument,
} from '../models/capacity.model.js';
import { createCapacityRepository } from '../repositories/capacity.repository.js';

const DEFAULT_EXPIRY_BATCH_SIZE = 100;
const MAX_EXPIRY_BATCH_SIZE = 500;
const DEFAULT_RELEASABLE_STATUSES: readonly CapacityReservationStatus[] = ['held', 'confirmed'];
const HOLD_ONLY_STATUSES: readonly CapacityReservationStatus[] = ['held'];

function assertPositiveSeats(seats: number): void {
  if (!Number.isSafeInteger(seats) || seats < 1 || seats > 20) {
    throw new AppError('VALIDATION_ERROR', 'seats must be an integer between 1 and 20');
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
    throw new AppError(
      'VALIDATION_ERROR',
      'pickupFraction and dropFraction must satisfy 0 <= pickup < drop <= 1',
    );
  }
}

function sameIndexes(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function toDto(doc: CapacityReservationDocument): CapacityReservationDto {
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

/**
 * Creates the segment-level ride capacity service governing bin initialization, transactional
 * seat holds, booking confirmation, and idempotent seat releases.
 */
export function createCapacityService(deps: CapacityServiceDependencies = {}): CapacityService {
  const repository = deps.repository ?? deps.store ?? createCapacityRepository();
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
        return await repository.runInTransaction(async (session) => {
          const existing = await repository.listSegments(input.rideId, session);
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

          await repository.insertSegments(input.rideId, bins, session);
          return { created: true, binCount: bins.length };
        }, input.session);
      } catch (error) {
        // Concurrent initializer outside caller transaction may win the unique index insert.
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await repository.listSegments(input.rideId);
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
      return repository.listSegments(rideId, session);
    },

    async getSegmentsByRideIds(rideIds, session) {
      const uniqueIds = [...new Set(rideIds)];
      if (uniqueIds.length === 0) return new Map();
      for (const rideId of uniqueIds) assertObjectId(rideId, 'rideId');
      const docs = await repository.listSegmentsByRideIds(uniqueIds, session);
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
        return await repository.runInTransaction(async (session) => {
          const segments = await repository.listSegments(input.rideId, session);
          assertContiguousBins(segments);
          const segmentIndexes = findOverlappingSegmentIndexes(
            segments.length,
            input.pickupFraction,
            input.dropFraction,
          );

          const existing = await repository.findReservationByBookingId(input.bookingId, session);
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
              reservation: toDto(existing),
              segmentIndexes: [...existing.segmentIndexes],
              replayed: true,
            };
          }

          // Update bins in deterministic ascending index order to minimize lock-order contention.
          for (const segmentIndex of segmentIndexes) {
            const decremented = await repository.decrementSegmentSeats({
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

          const created = await repository.createReservation(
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
            reservation: toDto(created),
            segmentIndexes,
            replayed: false,
          };
        }, input.session);
      } catch (error) {
        // Concurrent identical booking retry winning the bookingId unique index.
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await repository.findReservationByBookingId(input.bookingId);
          if (existing && existing.status !== 'released') {
            const segments = await repository.listSegments(input.rideId);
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
              reservation: toDto(existing),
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

      return repository.runInTransaction(async (session) => {
        const confirmed = await repository.transitionReservationStatus({
          bookingId: input.bookingId,
          fromStatuses: HOLD_ONLY_STATUSES,
          toStatus: 'confirmed',
          session,
        });
        if (confirmed) {
          return {
            reservation: toDto(confirmed),
            confirmed: true,
            alreadyConfirmed: false,
          };
        }

        const existing = await repository.findReservationByBookingId(input.bookingId, session);
        if (!existing) {
          throw new AppError('NOT_FOUND', 'Capacity reservation not found');
        }
        if (existing.status === 'confirmed') {
          return {
            reservation: toDto(existing),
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

      return repository.runInTransaction(async (session) => {
        const released = await repository.transitionReservationStatus({
          bookingId: input.bookingId,
          fromStatuses: allowedStatuses,
          toStatus: 'released',
          releasedAt: now,
          session,
        });

        if (!released) {
          const existing = await repository.findReservationByBookingId(input.bookingId, session);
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
              reservation: toDto(existing),
            };
          }
          return {
            outcome: 'status_mismatch',
            released: false,
            alreadyReleased: false,
            reservation: toDto(existing),
          };
        }

        const sortedIndexes = [...released.segmentIndexes].sort((a, b) => a - b);
        for (const segmentIndex of sortedIndexes) {
          const incremented = await repository.incrementSegmentSeats({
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
          reservation: toDto(released),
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
