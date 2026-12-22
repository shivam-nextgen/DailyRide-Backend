import { haversineDistanceMeters, type LngLat } from '../../utils/route-geometry.js';

/** Default urban road speed fallback when vehicle is stopped or GPS speed is noisy (30 km/h). */
export const DEFAULT_CITY_SPEED_MPS = 8.33;
/** Lower clamp (7.2 km/h) so traffic-light stops never produce infinite ETA. */
export const MIN_ETA_SPEED_MPS = 2;
/** Upper clamp (108 km/h) so GPS spikes do not show unrealistically short ETAs. */
export const MAX_ETA_SPEED_MPS = 30;
/** Multiplier converting straight-line distance to approximate urban road distance. */
export const DEFAULT_ROAD_FACTOR = 1.25;

export interface EtaEstimate {
  distanceMeters: number;
  speedUsedMps: number;
  etaSeconds: number;
  etaMinutes: number;
}

/** Deterministic ETA from remaining road distance and instantaneous/default speed. */
export function calculateRemainingEta(input: {
  distanceMeters: number;
  speedMps?: number | undefined;
  defaultSpeedMps?: number | undefined;
}): EtaEstimate {
  if (!Number.isFinite(input.distanceMeters) || input.distanceMeters < 0) {
    throw new RangeError('distanceMeters must be a non-negative finite number');
  }
  const distanceMeters = Math.round(input.distanceMeters);
  if (distanceMeters === 0) {
    return { distanceMeters: 0, speedUsedMps: 0, etaSeconds: 0, etaMinutes: 0 };
  }

  const fallback = input.defaultSpeedMps ?? DEFAULT_CITY_SPEED_MPS;
  const candidate =
    input.speedMps !== undefined &&
    Number.isFinite(input.speedMps) &&
    input.speedMps >= MIN_ETA_SPEED_MPS
      ? input.speedMps
      : fallback;
  const speedUsedMps = Math.min(MAX_ETA_SPEED_MPS, Math.max(MIN_ETA_SPEED_MPS, candidate));
  const etaSeconds = Math.ceil(distanceMeters / speedUsedMps);
  const etaMinutes = Math.ceil(etaSeconds / 60);

  return { distanceMeters, speedUsedMps, etaSeconds, etaMinutes };
}

/**
 * Fast, zero-quota live ETA between driver's current GPS fix and a passenger pickup/drop point.
 * Uses Haversine distance scaled by `roadFactor` (default `1.25`) instead of calling Maps API on
 * every location update.
 */
export function estimateEtaBetweenPoints(input: {
  currentLocation: LngLat;
  targetLocation: LngLat;
  currentSpeedMps?: number | undefined;
  roadFactor?: number | undefined;
}): EtaEstimate {
  const roadFactor = input.roadFactor ?? DEFAULT_ROAD_FACTOR;
  if (!Number.isFinite(roadFactor) || roadFactor < 1) {
    throw new RangeError('roadFactor must be a finite number >= 1');
  }
  const straightLine = haversineDistanceMeters(input.currentLocation, input.targetLocation);
  const approxRoadMeters = Math.round(straightLine * roadFactor);
  return calculateRemainingEta({
    distanceMeters: approxRoadMeters,
    speedMps: input.currentSpeedMps,
  });
}
