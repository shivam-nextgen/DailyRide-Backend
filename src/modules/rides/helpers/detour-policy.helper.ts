import { AppError } from '@/errors/app-error.js';
import type { MapsProvider } from '@/services/maps/maps-provider.js';
import {
  projectPointOntoRoute,
  type LngLat,
  type RouteIndex,
  type RouteProjection,
} from '@/utils/route-geometry.js';

/** Default tolerance (meters) treating a point on/beside the road as zero detour. */
export const DEFAULT_SNAP_TOLERANCE_METERS = 50;

/** Reason code emitted when a passenger pickup/drop fails detour validation. */
export type DetourRejectionReason = 'WRONG_DIRECTION' | 'DETOUR_LIMIT_EXCEEDED';

/** Result of the straight-line geometry detour pre-filter. */
export interface StraightLineDetourResult {
  allowed: boolean;
  reason?: DetourRejectionReason;
  pickupProjection: RouteProjection;
  dropProjection: RouteProjection;
  pickupOffsetMeters: number;
  dropOffsetMeters: number;
  /** Sum of straight-line perpendicular offsets from the canonical route. */
  combinedOffsetMeters: number;
  limitMeters: number;
  /** True when either point deviates past `snapToleranceMeters` (so a road check is warranted). */
  requiresRoadCheck: boolean;
}

/** Result of the road-network Maps detour calculation. */
export interface RoadDetourResult {
  allowed: boolean;
  reason?: 'DETOUR_LIMIT_EXCEEDED';
  extraDistanceMeters: number;
  extraDurationSeconds: number;
  detouredDistanceMeters: number;
  detouredDurationSeconds: number;
  limitMeters: number;
  /** False when the road API call was skipped because points sat within `snapToleranceMeters`. */
  roadCheckPerformed: boolean;
}

/**
 * Validates that a driver-selected per-ride detour limit is a non-negative integer bounded by the
 * Admin-configured city maximum (`effectiveMaxDetourMeters`). Single source of truth used by ride
 * publish and update.
 */
export function validateDriverDetourLimit(requestedMeters: number, cityMaxMeters: number): void {
  if (!Number.isSafeInteger(requestedMeters) || requestedMeters < 0) {
    throw new AppError('VALIDATION_ERROR', 'Detour limit must be a non-negative whole number.', {
      errors: [
        {
          path: 'driver_detour_limit_meters',
          message: 'Detour limit must be a non-negative integer in meters',
        },
      ],
    });
  }
  if (requestedMeters > cityMaxMeters) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Detour limit cannot exceed the city maximum of ${String(cityMaxMeters)} meters.`,
      {
        errors: [
          {
            path: 'driver_detour_limit_meters',
            message: `Maximum allowed detour is ${String(cityMaxMeters)} meters`,
          },
        ],
      },
    );
  }
}

/**
 * Fast, zero-API-cost geometry pre-filter for passenger pickup/drop detour checks.
 * Rejects wrong-direction matches and pickups/drops whose straight-line offset already exceeds the
 * ride's frozen `driverDetourLimitMeters` (plus GPS snapping tolerance).
 */
export function evaluateStraightLineDetour(input: {
  pickup: LngLat;
  drop: LngLat;
  route: RouteIndex | readonly LngLat[];
  driverDetourLimitMeters: number;
  snapToleranceMeters?: number;
}): StraightLineDetourResult {
  const tolerance = input.snapToleranceMeters ?? DEFAULT_SNAP_TOLERANCE_METERS;
  const limit = Math.max(0, input.driverDetourLimitMeters);

  const pickupProjection = projectPointOntoRoute(input.pickup, input.route);
  const dropProjection = projectPointOntoRoute(input.drop, input.route);
  const pickupOffsetMeters = pickupProjection.distanceFromRouteMeters;
  const dropOffsetMeters = dropProjection.distanceFromRouteMeters;
  const combinedOffsetMeters = pickupOffsetMeters + dropOffsetMeters;

  const base = {
    pickupProjection,
    dropProjection,
    pickupOffsetMeters,
    dropOffsetMeters,
    combinedOffsetMeters,
    limitMeters: limit,
    requiresRoadCheck: pickupOffsetMeters > tolerance || dropOffsetMeters > tolerance,
  };

  if (pickupProjection.fraction >= dropProjection.fraction) {
    return { ...base, allowed: false, reason: 'WRONG_DIRECTION' };
  }

  // Conservative lower bound: road detour cannot be shorter than the straight-line perpendicular
  // offset sum (beyond GPS tolerance). Passing here does NOT prove road detour fits — run
  // `evaluateRoadDetour` whenever `requiresRoadCheck` is true.
  const effectiveCap = limit + tolerance;
  if (
    pickupOffsetMeters > effectiveCap ||
    dropOffsetMeters > effectiveCap ||
    combinedOffsetMeters > effectiveCap
  ) {
    return { ...base, allowed: false, reason: 'DETOUR_LIMIT_EXCEEDED' };
  }

  return { ...base, allowed: true };
}

/**
 * Authoritative road-network detour check using the server-side Maps provider.
 * Measures actual extra driving distance via `origin -> pickup -> drop -> destination` against the
 * ride's canonical route distance and frozen `driverDetourLimitMeters`.
 */
export async function evaluateRoadDetour(input: {
  origin: LngLat;
  destination: LngLat;
  pickup: LngLat;
  drop: LngLat;
  canonicalDistanceMeters: number;
  canonicalDurationSeconds: number;
  driverDetourLimitMeters: number;
  maps: Pick<MapsProvider, 'computeRoute'>;
}): Promise<RoadDetourResult> {
  const limit = Math.max(0, input.driverDetourLimitMeters);
  const detoured = await input.maps.computeRoute({
    origin: [input.origin[0], input.origin[1]],
    waypoints: [
      [input.pickup[0], input.pickup[1]],
      [input.drop[0], input.drop[1]],
    ],
    destination: [input.destination[0], input.destination[1]],
  });

  const extraDistanceMeters = Math.max(0, detoured.distanceMeters - input.canonicalDistanceMeters);
  const extraDurationSeconds = Math.max(
    0,
    detoured.durationSeconds - input.canonicalDurationSeconds,
  );
  const allowed = extraDistanceMeters <= limit;

  return {
    allowed,
    ...(allowed ? {} : { reason: 'DETOUR_LIMIT_EXCEEDED' as const }),
    extraDistanceMeters,
    extraDurationSeconds,
    detouredDistanceMeters: detoured.distanceMeters,
    detouredDurationSeconds: detoured.durationSeconds,
    limitMeters: limit,
    roadCheckPerformed: true,
  };
}

/**
 * Two-stage detour check optimizing Maps API cost:
 * 1. Runs fast straight-line geometry pre-filter.
 * 2. Calls the paid road routing API ONLY if the pre-filter passes AND at least one point deviates
 *    beyond `snapToleranceMeters`.
 */
export async function checkPassengerDetour(input: {
  origin: LngLat;
  destination: LngLat;
  pickup: LngLat;
  drop: LngLat;
  route: RouteIndex | readonly LngLat[];
  canonicalDistanceMeters: number;
  canonicalDurationSeconds: number;
  driverDetourLimitMeters: number;
  maps: Pick<MapsProvider, 'computeRoute'>;
  snapToleranceMeters?: number;
}): Promise<{
  allowed: boolean;
  reason?: DetourRejectionReason;
  geometry: StraightLineDetourResult;
  road?: RoadDetourResult;
}> {
  const geometry = evaluateStraightLineDetour({
    pickup: input.pickup,
    drop: input.drop,
    route: input.route,
    driverDetourLimitMeters: input.driverDetourLimitMeters,
    ...(input.snapToleranceMeters === undefined
      ? {}
      : { snapToleranceMeters: input.snapToleranceMeters }),
  });
  if (!geometry.allowed) {
    return {
      allowed: false,
      ...(geometry.reason ? { reason: geometry.reason } : {}),
      geometry,
    };
  }

  if (!geometry.requiresRoadCheck) {
    return {
      allowed: true,
      geometry,
      road: {
        allowed: true,
        extraDistanceMeters: 0,
        extraDurationSeconds: 0,
        detouredDistanceMeters: input.canonicalDistanceMeters,
        detouredDurationSeconds: input.canonicalDurationSeconds,
        limitMeters: geometry.limitMeters,
        roadCheckPerformed: false,
      },
    };
  }

  const road = await evaluateRoadDetour({
    origin: input.origin,
    destination: input.destination,
    pickup: input.pickup,
    drop: input.drop,
    canonicalDistanceMeters: input.canonicalDistanceMeters,
    canonicalDurationSeconds: input.canonicalDurationSeconds,
    driverDetourLimitMeters: input.driverDetourLimitMeters,
    maps: input.maps,
  });
  return {
    allowed: road.allowed,
    ...(road.reason ? { reason: road.reason } : {}),
    geometry,
    road,
  };
}
