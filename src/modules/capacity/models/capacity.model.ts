import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '@/database/index.js';
import { CapacityReservationStatus } from '@/types/enums.js';

/**
 * Per-segment seat bin document belonging to a single ride.
 *
 * Invariant enforced at both application and schema levels:
 * `occupiedSeats + availableSeats === capacity`, with `0 <= occupiedSeats <= capacity` and
 * `0 <= availableSeats <= capacity`.
 *
 * Indexes (migration `v1`): `{ rideId: 1, segmentIndex: 1 }` unique compound index.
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

/** Hydrated lean or Mongoose document shape for `RideCapacitySegment`. */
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
  const cap = this.get('capacity') as number;
  const occupied = this.get('occupiedSeats') as number;
  const available = this.get('availableSeats') as number;
  if (end <= start) {
    this.invalidate('endFraction', 'endFraction must be greater than startFraction');
  }
  if (occupied + available !== cap) {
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

/** Mongoose model for per-segment ride capacity bins (`rideCapacitySegments`). */
export const RideCapacitySegmentModel = defineModel<RideCapacitySegment>(
  'RideCapacitySegment',
  rideCapacitySegmentSchema,
);

/**
 * Auditable seat reservation bound 1:1 to a booking (`bookingId_unique`).
 * Stores the exact `segmentIndexes` decremented so cancellations/expiries always restore the exact
 * same bins idempotently even if route code changes later.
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

/** Hydrated lean or Mongoose document shape for `CapacityReservation`. */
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
        validator: (value: unknown) => Array.isArray(value) && value.length >= 1,
        message: 'segmentIndexes must be a non-empty array',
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

/** Mongoose model for booking capacity reservations (`capacityReservations`). */
export const CapacityReservationModel = defineModel<CapacityReservation>(
  'CapacityReservation',
  capacityReservationSchema,
);
