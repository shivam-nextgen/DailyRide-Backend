import { Schema, type Types } from 'mongoose';
import {
  countField,
  createAppendOnlySchema,
  defineModel,
  enumField,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { Currency } from '../../types/enums.js';

export interface QuotedStop {
  address: string;
  location: { type: 'Point'; coordinates: [number, number] };
  snappedLocation: { type: 'Point'; coordinates: [number, number] };
  routeFraction: number;
  offsetMeters: number;
}

export interface FareSnapshot {
  fullRoutePricePerSeatPaise: number;
  segmentFraction: number;
  segmentDistanceMeters: number;
  canonicalDistanceMeters: number;
  seats: number;
  rawFarePaise: number;
  minimumFarePaise: number;
  minimumFareApplied: boolean;
  farePaise: number;
  commissionBasisPoints: number;
  commissionPercent: number;
  commissionPaise: number;
  taxPaise: number;
  driverEarningPaise: number;
  totalPassengerPayablePaise: number;
  currency: Currency;
  cityConfigVersion: number;
  pricingVersion: number;
  calculatedAt: Date;
}

/**
 * Ephemeral, immutable booking fare quote persisted before booking creation (F05).
 * Append-only so clients can never mutate a quoted price. TTL-indexed via migration v14.
 */
export interface BookingQuote {
  passengerId: Types.ObjectId;
  rideId: Types.ObjectId;
  driverId: Types.ObjectId;
  routeVersion: number;
  seats: number;
  pickup: QuotedStop;
  drop: QuotedStop;
  segmentDistanceMeters: number;
  segmentIndexes: number[];
  fareSnapshot: FareSnapshot;
  estimatedFarePaise: number;
  availableWalletBalancePaise: number;
  walletShortfallPaise: number;
  sufficientWalletFunds: boolean;
  expiresAt: Date;
}

export type BookingQuoteDocument = BookingQuote & {
  _id: Types.ObjectId;
  createdAt: Date;
};

const pointSchema = new Schema(
  {
    type: { type: String, enum: ['Point'], required: true },
    coordinates: { type: [Number], required: true },
  },
  { _id: false },
);

const quotedStopSchema = new Schema(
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

const bookingQuoteSchema = createAppendOnlySchema(
  {
    passengerId: refField('users'),
    rideId: refField('rides'),
    driverId: refField('users'),
    routeVersion: countField({ min: 1 }),
    seats: countField({ min: 1 }),
    pickup: { type: quotedStopSchema, required: true },
    drop: { type: quotedStopSchema, required: true },
    segmentDistanceMeters: countField({ min: 1 }),
    segmentIndexes: { type: [Number], required: true },
    fareSnapshot: { type: fareSnapshotSchema, required: true },
    estimatedFarePaise: paiseField(),
    availableWalletBalancePaise: paiseField(),
    walletShortfallPaise: paiseField(),
    sufficientWalletFunds: { type: Boolean, required: true },
    expiresAt: { type: Date, required: true },
  },
  { collection: 'bookingQuotes' },
);

export const BookingQuoteModel = defineModel<BookingQuote>('BookingQuote', bookingQuoteSchema);
