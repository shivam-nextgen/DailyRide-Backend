import { Schema } from 'mongoose';
import { countField, enumField, geoPointSchema, paiseField } from '@/database/index.js';
import { Currency } from '@/types/enums.js';

/** Geo-snapped pickup or drop stop stored immutably on a quote or booking. */
export interface QuotedStop {
  address: string;
  location: { type: 'Point'; coordinates: [number, number] };
  snappedLocation: { type: 'Point'; coordinates: [number, number] };
  routeFraction: number;
  offsetMeters: number;
}

/** Exact integer-paise fare split snapshot frozen onto a quote or booking. */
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

/** Shared Mongoose sub-schema for route-snapped pickup/drop stops. */
export const bookingStopSchema = new Schema(
  {
    address: { type: String, required: true, trim: true, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
    snappedLocation: { type: geoPointSchema, required: true },
    routeFraction: { type: Number, required: true, min: 0, max: 1 },
    offsetMeters: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

/** Shared Mongoose sub-schema for integer-paise booking fare snapshots. */
export const fareSnapshotSchema = new Schema(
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
