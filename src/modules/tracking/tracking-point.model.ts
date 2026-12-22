import { Schema, Types } from 'mongoose';
import {
  createAppendOnlySchema,
  defineModel,
  refField,
} from '../../database/schema-conventions.js';
import type { SanitizedRideLocation } from './location-ingestion.service.js';

/** Default retention period for sampled GPS tracking points (30 days). */
export const TRACKING_RETENTION_DAYS = 30;
export const TRACKING_RETENTION_SECONDS = TRACKING_RETENTION_DAYS * 24 * 3600;
export const MAX_TRAIL_POINTS = 500;

/**
 * Sampled driver GPS point (persisted separately from core `rides` documents, default every 30s).
 * Reuses migration v1 indexes (`rideId_recordedAt`, `location_2dsphere`) and v16 TTL (`recordedAt_ttl`).
 */
export interface RideTrackingPoint {
  rideId: Types.ObjectId;
  driverId: Types.ObjectId;
  location: { type: 'Point'; coordinates: [number, number] };
  speed: number;
  bearing: number;
  recordedAt: Date;
}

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

export const RideTrackingPointModel = defineModel<RideTrackingPoint>(
  'RideTrackingPoint',
  rideTrackingPointSchema,
);

export interface TrackingPersistenceStore {
  insertPoint(point: RideTrackingPoint): Promise<void>;
  listRecentByRide(rideId: string, limit: number): Promise<RideTrackingPointDocument[]>;
}

const defaultStore: TrackingPersistenceStore = {
  async insertPoint(point) {
    await RideTrackingPointModel.create(point);
  },
  async listRecentByRide(rideId, limit) {
    return RideTrackingPointModel.find({ rideId: new Types.ObjectId(rideId) })
      .sort({ recordedAt: -1 })
      .limit(limit)
      .lean<RideTrackingPointDocument[]>()
      .exec();
  },
};

export function createTrackingPersistenceService(store: TrackingPersistenceStore = defaultStore) {
  return {
    async recordSample(location: SanitizedRideLocation, driverId: string): Promise<void> {
      await store.insertPoint({
        rideId: new Types.ObjectId(location.rideId),
        driverId: new Types.ObjectId(driverId),
        location: { type: 'Point', coordinates: [location.lng, location.lat] },
        speed: location.speed,
        bearing: location.bearing,
        recordedAt: new Date(location.ts),
      });
    },

    async getRecentTrail(rideId: string, limit = 100): Promise<RideTrackingPointDocument[]> {
      if (!Types.ObjectId.isValid(rideId)) return [];
      const bounded = Math.min(MAX_TRAIL_POINTS, Math.max(1, Math.trunc(limit)));
      return store.listRecentByRide(rideId, bounded);
    },
  };
}
