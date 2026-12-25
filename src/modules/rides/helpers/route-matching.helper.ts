import { buildRouteIndex, type LngLat, type RouteIndex } from '@/utils/route-geometry.js';
import type { RideDocument } from '../models/ride.model.js';
import {
  DEFAULT_SNAP_TOLERANCE_METERS,
  evaluateStraightLineDetour,
} from './detour-policy.helper.js';

/** Default corridor snapping tolerance (meters). */
export const DEFAULT_SNAPPING_TOLERANCE_METERS = 1_000;
/** Minimum travelled route segment distance (meters) to avoid degenerate zero-fare matches. */
export const MIN_SEGMENT_DISTANCE_METERS = 100;

/** Reason code when pickup/drop coordinates do not align with a ride route. */
export type RouteMatchRejectionReason =
  | 'PICKUP_OFF_ROUTE'
  | 'DROP_OFF_ROUTE'
  | 'WRONG_DIRECTION'
  | 'SEGMENT_TOO_SHORT'
  | 'DETOUR_LIMIT_EXCEEDED';

/** Projected pickup or drop point along a ride route. */
export interface MatchedStop {
  snappedPoint: [number, number];
  routeFraction: number;
  offsetMeters: number;
  segmentIndex: number;
}

/** Successful route corridor match result. */
export interface RouteMatchSuccess {
  matched: true;
  pickup: MatchedStop;
  drop: MatchedStop;
  /** `drop.routeFraction - pickup.routeFraction`, strictly in `(0, 1]`. */
  segmentFraction: number;
  /** Segment distance computed against the canonical route distance, in integer meters. */
  segmentDistanceMeters: number;
  combinedOffsetMeters: number;
  requiresRoadDetourCheck: boolean;
}

/** Failed route corridor match result with rejection discriminator. */
export interface RouteMatchFailure {
  matched: false;
  reason: RouteMatchRejectionReason;
  pickup: MatchedStop;
  drop: MatchedStop;
}

/** Union of route matching outcomes. */
export type RouteMatchResult = RouteMatchSuccess | RouteMatchFailure;

/** Input parameters for `matchPickupDropToRoute`. */
export interface MatchPickupDropInput {
  pickup: LngLat;
  drop: LngLat;
  route: RouteIndex | readonly LngLat[];
  /** Canonical road distance from Google/provider; defaults to decoded polyline length. */
  canonicalDistanceMeters?: number;
  driverDetourLimitMeters: number;
  maxSnapDistanceMeters?: number;
  maxPickupSnapDistanceMeters?: number;
  maxDropSnapDistanceMeters?: number;
  minSegmentDistanceMeters?: number;
  gpsSnapToleranceMeters?: number;
}

/**
 * Matches a passenger's pickup and drop against a ride's canonical route geometry.
 * Uses deterministic in-process linear-referencing geometry checks.
 */
export function matchPickupDropToRoute(input: MatchPickupDropInput): RouteMatchResult {
  const index = Array.isArray(input.route)
    ? buildRouteIndex(input.route)
    : (input.route as RouteIndex);
  const maxSnap = input.maxSnapDistanceMeters ?? DEFAULT_SNAPPING_TOLERANCE_METERS;
  const maxPickupSnap = input.maxPickupSnapDistanceMeters ?? maxSnap;
  const maxDropSnap = input.maxDropSnapDistanceMeters ?? maxSnap;
  const minSegment = input.minSegmentDistanceMeters ?? MIN_SEGMENT_DISTANCE_METERS;
  const gpsTolerance = input.gpsSnapToleranceMeters ?? DEFAULT_SNAP_TOLERANCE_METERS;

  const detour = evaluateStraightLineDetour({
    pickup: input.pickup,
    drop: input.drop,
    route: index,
    driverDetourLimitMeters: input.driverDetourLimitMeters,
    snapToleranceMeters: gpsTolerance,
  });

  const pickup: MatchedStop = {
    snappedPoint: detour.pickupProjection.snappedPoint,
    routeFraction: detour.pickupProjection.fraction,
    offsetMeters: detour.pickupOffsetMeters,
    segmentIndex: detour.pickupProjection.segmentIndex,
  };
  const drop: MatchedStop = {
    snappedPoint: detour.dropProjection.snappedPoint,
    routeFraction: detour.dropProjection.fraction,
    offsetMeters: detour.dropOffsetMeters,
    segmentIndex: detour.dropProjection.segmentIndex,
  };

  if (pickup.offsetMeters > maxPickupSnap) {
    return { matched: false, reason: 'PICKUP_OFF_ROUTE', pickup, drop };
  }
  if (drop.offsetMeters > maxDropSnap) {
    return { matched: false, reason: 'DROP_OFF_ROUTE', pickup, drop };
  }
  if (pickup.routeFraction >= drop.routeFraction) {
    return { matched: false, reason: 'WRONG_DIRECTION', pickup, drop };
  }

  const canonicalDistance = input.canonicalDistanceMeters ?? index.totalMeters;
  const segmentFraction = drop.routeFraction - pickup.routeFraction;
  const segmentDistanceMeters = Math.round(canonicalDistance * segmentFraction);
  if (segmentDistanceMeters < minSegment) {
    return { matched: false, reason: 'SEGMENT_TOO_SHORT', pickup, drop };
  }

  if (!detour.allowed) {
    return {
      matched: false,
      reason: detour.reason === 'WRONG_DIRECTION' ? 'WRONG_DIRECTION' : 'DETOUR_LIMIT_EXCEEDED',
      pickup,
      drop,
    };
  }

  return {
    matched: true,
    pickup,
    drop,
    segmentFraction,
    segmentDistanceMeters,
    combinedOffsetMeters: detour.combinedOffsetMeters,
    requiresRoadDetourCheck: detour.requiresRoadCheck,
  };
}

/** Pair of candidate ride document and successful corridor route match. */
export interface MatchedCandidateRide {
  ride: RideDocument;
  match: RouteMatchSuccess;
}

/**
 * Matches and ranks candidate rides without mutating the input list.
 * Ranked by smallest combined pickup+drop offset from the canonical route, then earliest departure.
 */
export function matchCandidateRides(
  candidates: readonly RideDocument[],
  input: {
    pickup: LngLat;
    drop: LngLat;
    maxSnapDistanceMeters?: number;
    minSegmentDistanceMeters?: number;
    gpsSnapToleranceMeters?: number;
  },
): MatchedCandidateRide[] {
  const matched: MatchedCandidateRide[] = [];
  for (const ride of candidates) {
    const coords = ride.route.geometry.coordinates;
    if (coords.length < 2) continue;
    const globalSnap = input.maxSnapDistanceMeters ?? DEFAULT_SNAPPING_TOLERANCE_METERS;
    const result = matchPickupDropToRoute({
      pickup: input.pickup,
      drop: input.drop,
      route: coords,
      canonicalDistanceMeters: ride.route.distanceMeters,
      driverDetourLimitMeters: ride.driverDetourLimitMeters,
      maxPickupSnapDistanceMeters:
        ride.pickupRadiusMeters === undefined
          ? globalSnap
          : Math.min(globalSnap, ride.pickupRadiusMeters),
      maxDropSnapDistanceMeters:
        ride.dropRadiusMeters === undefined
          ? globalSnap
          : Math.min(globalSnap, ride.dropRadiusMeters),
      ...(input.minSegmentDistanceMeters === undefined
        ? {}
        : { minSegmentDistanceMeters: input.minSegmentDistanceMeters }),
      ...(input.gpsSnapToleranceMeters === undefined
        ? {}
        : { gpsSnapToleranceMeters: input.gpsSnapToleranceMeters }),
    });
    if (result.matched) matched.push({ ride, match: result });
  }

  return matched.sort(
    (a, b) =>
      a.match.combinedOffsetMeters - b.match.combinedOffsetMeters ||
      a.ride.departureAt.getTime() - b.ride.departureAt.getTime(),
  );
}
