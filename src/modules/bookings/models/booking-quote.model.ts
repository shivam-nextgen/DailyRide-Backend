import type { Types } from 'mongoose';
import {
  countField,
  createAppendOnlySchema,
  defineModel,
  paiseField,
  refField,
} from '@/database/index.js';
import {
  bookingStopSchema,
  fareSnapshotSchema,
  type FareSnapshot,
  type QuotedStop,
} from './booking-subschemas.js';

export type { FareSnapshot, QuotedStop } from './booking-subschemas.js';

/**
 * Ephemeral, immutable booking fare quote persisted before booking creation.
 * Append-only so clients can never mutate a quoted price. TTL-indexed via migration `v14`.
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

/** Hydrated lean or Mongoose document shape for `BookingQuote`. */
export type BookingQuoteDocument = BookingQuote & {
  _id: Types.ObjectId;
  createdAt: Date;
};

const bookingQuoteSchema = createAppendOnlySchema(
  {
    passengerId: refField('users'),
    rideId: refField('rides'),
    driverId: refField('users'),
    routeVersion: countField({ min: 1 }),
    seats: countField({ min: 1 }),
    pickup: { type: bookingStopSchema, required: true },
    drop: { type: bookingStopSchema, required: true },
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

/** Mongoose model for immutable ephemeral booking fare quotes (`bookingQuotes`). */
export const BookingQuoteModel = defineModel<BookingQuote>('BookingQuote', bookingQuoteSchema);
