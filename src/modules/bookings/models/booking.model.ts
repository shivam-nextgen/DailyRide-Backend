import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '@/database/index.js';
import { BookingPaymentStatus, BookingStatus, CancelledBy } from '@/types/enums.js';
import {
  bookingStopSchema,
  fareSnapshotSchema,
  type FareSnapshot,
  type QuotedStop,
} from './booking-subschemas.js';

/**
 * Authoritative passenger booking record linking immutable fare snapshot, segment capacity
 * reservation, and passenger wallet hold.
 *
 * Indexes (v1 + v15):
 * - `bookingCode_unique`
 * - `idempotencyKey_unique_sparse`
 * - `rideId_status`
 * - `passengerId_status_createdAt`
 * - `driverId_status_createdAt`
 * - `expiry_pending_partial` (non-TTL business expiry index)
 */
export interface Booking {
  bookingCode: string;
  rideId: Types.ObjectId;
  driverId: Types.ObjectId;
  passengerId: Types.ObjectId;
  quoteId: Types.ObjectId;
  routeVersion: number;
  seats: number;
  pickup: QuotedStop;
  drop: QuotedStop;
  segmentDistanceMeters: number;
  segmentIndexes: number[];
  fareSnapshot: FareSnapshot;
  finalFareSnapshot?: FareSnapshot | undefined;
  actualDistanceMeters?: number | undefined;
  aboveHoldPaise?: number | undefined;
  walletHoldId: Types.ObjectId;
  capacityReservationId: Types.ObjectId;
  paymentStatus: BookingPaymentStatus;
  status: BookingStatus;
  idempotencyKey: string;
  rideOtpHash?: string | undefined;
  rideOtpAttempts: number;
  rideOtpIssuedAt?: Date | undefined;
  rideOtpVerifiedAt?: Date | undefined;
  pickedAt?: Date | undefined;
  droppedAt?: Date | undefined;
  cancelledBy?: CancelledBy | undefined;
  cancelReason?: string | undefined;
  cancellationFeePaise: number;
  refundPaise: number;
  expiresAt?: Date | undefined;
  completedAt?: Date | undefined;
}

/** Hydrated lean or Mongoose document shape for `Booking`. */
export type BookingDocument = Booking & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const bookingSchema = createSchema(
  {
    bookingCode: { type: String, required: true, trim: true, maxlength: 32, immutable: true },
    rideId: { ...refField('rides'), immutable: true },
    driverId: { ...refField('users'), immutable: true },
    passengerId: { ...refField('users'), immutable: true },
    quoteId: { ...refField('bookingQuotes'), immutable: true },
    routeVersion: { ...countField({ min: 1 }), immutable: true },
    seats: { ...countField({ min: 1 }), immutable: true },
    pickup: { type: bookingStopSchema, required: true, immutable: true },
    drop: { type: bookingStopSchema, required: true, immutable: true },
    segmentDistanceMeters: { ...countField({ min: 1 }), immutable: true },
    segmentIndexes: { type: [Number], required: true, immutable: true },
    fareSnapshot: { type: fareSnapshotSchema, required: true, immutable: true },
    finalFareSnapshot: { type: fareSnapshotSchema },
    actualDistanceMeters: countField({ required: false, min: 1 }),
    aboveHoldPaise: paiseField({ required: false }),
    walletHoldId: { ...refField('walletHolds'), immutable: true },
    capacityReservationId: { ...refField('capacityReservations'), immutable: true },
    paymentStatus: enumField(BookingPaymentStatus, { default: 'held' }),
    status: enumField(BookingStatus, { default: 'awaiting_driver' }),
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 128,
      immutable: true,
    },
    rideOtpHash: { type: String },
    rideOtpAttempts: countField({ min: 0, default: 0 }),
    rideOtpIssuedAt: { type: Date },
    rideOtpVerifiedAt: { type: Date },
    pickedAt: { type: Date },
    droppedAt: { type: Date },
    cancelledBy: enumField(CancelledBy, { required: false }),
    cancelReason: { type: String, trim: true, maxlength: 500 },
    cancellationFeePaise: paiseField({ default: 0 }),
    refundPaise: paiseField({ default: 0 }),
    expiresAt: { type: Date },
    completedAt: { type: Date },
  },
  { collection: 'bookings' },
);

lockFields(bookingSchema, [
  'bookingCode',
  'rideId',
  'driverId',
  'passengerId',
  'quoteId',
  'routeVersion',
  'seats',
  'pickup',
  'drop',
  'segmentDistanceMeters',
  'segmentIndexes',
  'fareSnapshot',
  'walletHoldId',
  'capacityReservationId',
  'idempotencyKey',
]);

/** Mongoose model for authoritative passenger bookings (`bookings`). */
export const BookingModel = defineModel<Booking>('Booking', bookingSchema);
