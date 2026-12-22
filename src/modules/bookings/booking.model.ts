import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { BookingPaymentStatus, BookingStatus, CancelledBy, Currency } from '../../types/enums.js';
import type { FareSnapshot, QuotedStop } from './booking-quote.model.js';

/**
 * Authoritative passenger booking record linking immutable fare snapshot, segment capacity
 * reservation, and passenger wallet hold (F06).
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

export type BookingDocument = Booking & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const pointSchema = new Schema(
  {
    type: { type: String, enum: ['Point'], required: true },
    coordinates: { type: [Number], required: true },
  },
  { _id: false },
);

const stopSchema = new Schema(
  {
    address: { type: String, required: true, trim: true, maxlength: 300 },
    location: { type: pointSchema, required: true },
    snappedLocation: { type: pointSchema, required: true },
    routeFraction: { type: Number, required: true, min: 0, max: 1 },
    offsetMeters: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const fareSnapshotSchema = new Schema(
  {
    fullRoutePricePerSeatPaise: { ...paiseField(), min: 1 },
    segmentFraction: { type: Number, required: true, min: 0, max: 1 },
    segmentDistanceMeters: countField({ min: 1 }),
    canonicalDistanceMeters: countField({ min: 1 }),
    seats: countField({ min: 1 }),
    rawFarePaise: paiseField(),
    minimumFarePaise: paiseField(),
    minimumFareApplied: { type: Boolean, required: true },
    farePaise: paiseField(),
    commissionBasisPoints: countField({ min: 0 }),
    commissionPercent: { type: Number, required: true, min: 0, max: 100 },
    commissionPaise: paiseField(),
    taxPaise: paiseField(),
    driverEarningPaise: paiseField(),
    totalPassengerPayablePaise: paiseField(),
    currency: enumField(Currency),
    cityConfigVersion: countField({ min: 1 }),
    pricingVersion: countField({ min: 1 }),
    calculatedAt: { type: Date, required: true },
  },
  { _id: false },
);

const bookingSchema = createSchema(
  {
    bookingCode: { type: String, required: true, trim: true, maxlength: 32, immutable: true },
    rideId: { ...refField('rides'), immutable: true },
    driverId: { ...refField('users'), immutable: true },
    passengerId: { ...refField('users'), immutable: true },
    quoteId: { ...refField('bookingQuotes'), immutable: true },
    routeVersion: { ...countField({ min: 1 }), immutable: true },
    seats: { ...countField({ min: 1 }), immutable: true },
    pickup: { type: stopSchema, required: true, immutable: true },
    drop: { type: stopSchema, required: true, immutable: true },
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

export const BookingModel = defineModel<Booking>('Booking', bookingSchema);
