import { AppError } from '@/errors/app-error.js';
import type {
  CapacityReservationDto,
  ReserveSegmentsInput,
} from '../interfaces/capacity.interface.js';
import type {
  CapacityReservationDocument,
  RideCapacitySegmentDocument,
} from '../models/capacity.model.js';

/** Validates that a seat reservation request specifies an integer in `[1, 20]`. */
export function assertPositiveSeats(seats: number): void {
  if (!Number.isSafeInteger(seats) || seats < 1 || seats > 20) {
    throw new AppError('VALIDATION_ERROR', 'seats must be an integer between 1 and 20');
  }
}

/** Validates that normalized pickup/drop route fractions satisfy `0 <= pickup < drop <= 1`. */
export function assertValidFractions(pickupFraction: number, dropFraction: number): void {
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

/** Converts a `CapacityReservationDocument` into a public `CapacityReservationDto`. */
export function toReservationDto(doc: CapacityReservationDocument): CapacityReservationDto {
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

/** Checks idempotent equivalence between an existing capacity reservation and a retry payload. */
export function matchesReservation(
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

/** Verifies that initialized capacity segments form a contiguous `0..N-1` index sequence. */
export function assertContiguousBins(segments: readonly RideCapacitySegmentDocument[]): void {
  if (segments.length === 0) {
    throw new AppError('CONFLICT', 'Ride capacity segments have not been initialized');
  }
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]?.segmentIndex !== i) {
      throw new AppError('CONFLICT', 'Ride capacity segments are incomplete or corrupted');
    }
  }
}
