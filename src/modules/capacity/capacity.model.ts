import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';
import { CapacityReservationStatus } from '../../types/enums.js';

/**
 * One deterministic route-distance capacity bin belonging to a ride.
 * Unique index `rideId_segmentIndex_unique` enforces one doc per bin.
 * Invariant: `occupiedSeats + availableSeats === capacity`.
 */
export interface RideCapacitySegment {
  rideId: Types.ObjectId;
  segmentIndex: number;
  startFraction: number;
  endFraction: number;
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

export type RideCapacitySegmentDocument = RideCapacitySegment & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const rideCapacitySegmentSchema = createSchema(
  {
    rideId: { ...refField('rides'), immutable: true },
    segmentIndex: { ...countField({ min: 0 }), immutable: true },
    startFraction: { type: Number, required: true, min: 0, max: 1, immutable: true },
    endFraction: { type: Number, required: true, min: 0, max: 1, immutable: true },
    capacity: { ...countField({ min: 1 }), immutable: true },
    occupiedSeats: countField({ min: 0, default: 0 }),
    availableSeats: countField({ min: 0 }),
  },
  { collection: 'rideCapacitySegments' },
);

rideCapacitySegmentSchema.pre('validate', function () {
  const start = this.get('startFraction') as number;
  const end = this.get('endFraction') as number;
  if (!(start < end)) {
    this.invalidate('endFraction', 'endFraction must be greater than startFraction');
  }
  const capacity = this.get('capacity') as number;
  const occupied = this.get('occupiedSeats') as number;
  const available = this.get('availableSeats') as number;
  if (occupied + available !== capacity) {
    this.invalidate('availableSeats', 'occupiedSeats + availableSeats must equal capacity');
  }
});

lockFields(rideCapacitySegmentSchema, [
  'rideId',
  'segmentIndex',
  'startFraction',
  'endFraction',
  'capacity',
]);

export const RideCapacitySegmentModel = defineModel<RideCapacitySegment>(
  'RideCapacitySegment',
  rideCapacitySegmentSchema,
);

/**
 * Per-booking reservation record storing the exact `segmentIndexes` reserved, so cancellations
 * and expiries release the exact same bins idempotently even if binning rules ever change.
 * Unique index `bookingId_unique` enforces at most one reservation per booking.
 */
export interface CapacityReservation {
  rideId: Types.ObjectId;
  bookingId: Types.ObjectId;
  passengerId: Types.ObjectId;
  seats: number;
  segmentIndexes: number[];
  status: CapacityReservationStatus;
  releasedAt?: Date | undefined;
}

export type CapacityReservationDocument = CapacityReservation & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const capacityReservationSchema = createSchema(
  {
    rideId: { ...refField('rides'), immutable: true },
    bookingId: { ...refField('bookings'), immutable: true },
    passengerId: { ...refField('users'), immutable: true },
    seats: { ...countField({ min: 1 }), immutable: true },
    segmentIndexes: {
      type: [{ type: Number, min: 0 }],
      required: true,
      immutable: true,
      validate: {
        validator: (value: unknown) =>
          Array.isArray(value) &&
          value.length > 0 &&
          value.every((n) => Number.isSafeInteger(n) && (n as number) >= 0),
        message: 'segmentIndexes must be a non-empty array of non-negative integers',
      },
    },
    status: enumField(CapacityReservationStatus, { default: 'held' }),
    releasedAt: { type: Date },
  },
  { collection: 'capacityReservations' },
);

lockFields(capacityReservationSchema, [
  'rideId',
  'bookingId',
  'passengerId',
  'seats',
  'segmentIndexes',
]);

export const CapacityReservationModel = defineModel<CapacityReservation>(
  'CapacityReservation',
  capacityReservationSchema,
);
