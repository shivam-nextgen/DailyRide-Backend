import { Schema, type Types } from 'mongoose';
import { createAppendOnlySchema, defineModel, refField } from '@/database/index.js';

/** Default retention window for sampled GPS points (30 days). */
export const TRACKING_RETENTION_DAYS = 30;
/** Retention window expressed in seconds for MongoDB TTL indexing. */
export const TRACKING_RETENTION_SECONDS = TRACKING_RETENTION_DAYS * 24 * 3600;
/** Hard cap on returned historical GPS trail points per query. */
export const MAX_TRAIL_POINTS = 500;

/** Sampled driver GPS telemetry document stored in append-only `rideTrackingPoints`. */
export interface RideTrackingPoint {
  rideId: Types.ObjectId;
  driverId: Types.ObjectId;
  location: { type: 'Point'; coordinates: [number, number] };
  speed: number;
  bearing: number;
  recordedAt: Date;
}

/** Hydrated lean/object representation of a `RideTrackingPoint` document. */
export type RideTrackingPointDocument = RideTrackingPoint & {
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

const rideTrackingPointSchema = createAppendOnlySchema(
  {
    rideId: refField('rides'),
    driverId: refField('users'),
    location: { type: pointSchema, required: true },
    speed: { type: Number, required: true, min: 0, max: 60 },
    bearing: { type: Number, required: true, min: 0, max: 360 },
    recordedAt: { type: Date, required: true },
  },
  { collection: 'rideTrackingPoints' },
);

/** Append-only Mongoose model for sampled GPS tracking points. */
export const RideTrackingPointModel = defineModel<RideTrackingPoint>(
  'RideTrackingPoint',
  rideTrackingPointSchema,
);
