import { Types } from 'mongoose';
import type {
  TrackingPersistenceService,
  TrackingPersistenceStore,
} from '../interfaces/tracking.interface.js';
import { MAX_TRAIL_POINTS } from '../models/tracking-point.model.js';
import { createTrackingPersistenceRepository } from '../repositories/tracking.repository.js';

const defaultStore = createTrackingPersistenceRepository();

/**
 * Creates the service recording periodic sampled GPS telemetry to `rideTrackingPoints`
 * and reading recent bounded route trails for completed or active rides.
 */
export function createTrackingPersistenceService(
  store: TrackingPersistenceStore = defaultStore,
): TrackingPersistenceService {
  return {
    async recordSample(location, driverId) {
      await store.insertPoint({
        rideId: new Types.ObjectId(location.rideId),
        driverId: new Types.ObjectId(driverId),
        location: { type: 'Point', coordinates: [location.lng, location.lat] },
        speed: location.speed,
        bearing: location.bearing,
        recordedAt: new Date(location.ts),
      });
    },

    async getRecentTrail(rideId, limit = 100) {
      if (!Types.ObjectId.isValid(rideId)) return [];
      const bounded = Math.min(MAX_TRAIL_POINTS, Math.max(1, Math.trunc(limit)));
      return store.listRecentByRide(rideId, bounded);
    },
  };
}
