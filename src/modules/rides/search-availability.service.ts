import type { BookingMode, Currency, VehicleTypeCode } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import type { LngLat } from '../../utils/route-geometry.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import type { RideCapacitySegmentDocument } from '../capacity/capacity.model.js';
import {
  findOverlappingSegmentIndexes,
  minAvailableSeats,
  type SegmentAvailabilityLike,
} from '../capacity/segment-bins.js';
import { MAX_CANDIDATE_RESULTS, type CandidateSearchService } from './candidate-search.service.js';
import { calculateSegmentFareQuote } from './fare-quote.js';
import { matchCandidateRides, type MatchedCandidateRide } from './route-matching.js';

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;

export interface ProjectedAvailability {
  /** Minimum available seats across the passenger's overlapping route bins. */
  availableSeats: number;
  /** Overlapping bin indexes queried for this projection. */
  segmentIndexes: number[];
  /** Total bins initialized for the ride. */
  binCount: number;
}

export interface RideSearchResultItem {
  rideId: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  vehicleTypeCode: VehicleTypeCode;
  bookingMode: BookingMode;
  womenOnly: boolean;
  departureAt: string;
  expectedEndAt: string;
  origin: { address: string; location: [number, number] };
  destination: { address: string; location: [number, number] };
  driverDetourLimitMeters: number;
  match: {
    pickupSnapped: [number, number];
    dropSnapped: [number, number];
    pickupFraction: number;
    dropFraction: number;
    pickupOffsetMeters: number;
    dropOffsetMeters: number;
    segmentDistanceMeters: number;
    requiresRoadDetourCheck: boolean;
  };
  availability: ProjectedAvailability;
  fareQuote: {
    currency: Currency;
    seats: number;
    farePaise: number;
    rawFarePaise: number;
    minimumFareApplied: boolean;
    commissionPaise: number;
    driverEarningPaise: number;
    pricingVersion: number;
    cityConfigVersion: number;
  };
}

export interface RideSearchInput {
  passengerId: string;
  pickup: LngLat;
  drop: LngLat;
  departureAt: Date;
  seats: number;
  vehicleTypes?: readonly VehicleTypeCode[] | undefined;
  windowMinutes?: number | undefined;
  matchRadiusMeters?: number | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface RideSearchResponse {
  cityId: string;
  items: RideSearchResultItem[];
  page: number;
  limit: number;
  hasMore: boolean;
  /** Always false: booking re-verifies capacity, fare and ride state inside a transaction. */
  authoritative: false;
}

function isContiguousSegments(segments: readonly SegmentAvailabilityLike[]): boolean {
  if (segments.length === 0) return false;
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i]?.segmentIndex !== i) return false;
  }
  return true;
}

/**
 * Pure projection of seat availability strictly from per-segment bins.
 *
 * **Never** falls back to a ride's global `totalPassengerSeats` field. Returns `null` when bins
 * are missing, incomplete, or do not have enough seats on every overlapping bin (fail closed).
 */
export function projectSegmentAvailability(
  segments: readonly SegmentAvailabilityLike[] | undefined,
  pickupFraction: number,
  dropFraction: number,
  requestedSeats: number,
): ProjectedAvailability | null {
  if (!segments || !isContiguousSegments(segments)) return null;
  if (!Number.isSafeInteger(requestedSeats) || requestedSeats < 1) return null;

  let segmentIndexes: number[];
  let availableSeats: number;
  try {
    segmentIndexes = findOverlappingSegmentIndexes(segments.length, pickupFraction, dropFraction);
    availableSeats = minAvailableSeats(segments, segmentIndexes);
  } catch {
    return null;
  }

  if (availableSeats < requestedSeats) return null;
  return {
    availableSeats,
    segmentIndexes,
    binCount: segments.length,
  };
}

function buildSearchItem(
  matched: MatchedCandidateRide,
  availability: ProjectedAvailability,
  seats: number,
  clock: Clock,
): RideSearchResultItem {
  const { ride, match } = matched;
  const quote = calculateSegmentFareQuote({
    fullRoutePricePerSeatPaise: ride.pricePerSeatFullRoutePaise,
    canonicalDistanceMeters: ride.route.distanceMeters,
    segmentDistanceMeters: match.segmentDistanceMeters,
    seats,
    minimumFarePerSeatPaise: ride.pricingSnapshot.minFarePaise,
    commissionBasisPoints: ride.pricingSnapshot.commissionBasisPoints,
    currency: ride.pricingSnapshot.currency,
    cityConfigVersion: ride.pricingSnapshot.cityConfigVersion,
    clock,
  });

  return {
    rideId: ride._id.toHexString(),
    driverId: ride.driverId.toHexString(),
    vehicleId: ride.vehicleId.toHexString(),
    cityId: ride.cityId.toHexString(),
    vehicleTypeCode: ride.vehicleTypeCode,
    bookingMode: ride.bookingMode,
    womenOnly: ride.womenOnly,
    departureAt: ride.departureAt.toISOString(),
    expectedEndAt: ride.expectedEndAt.toISOString(),
    origin: { address: ride.origin.address, location: [...ride.origin.location.coordinates] },
    destination: {
      address: ride.destination.address,
      location: [...ride.destination.location.coordinates],
    },
    driverDetourLimitMeters: ride.driverDetourLimitMeters,
    match: {
      pickupSnapped: match.pickup.snappedPoint,
      dropSnapped: match.drop.snappedPoint,
      pickupFraction: match.pickup.routeFraction,
      dropFraction: match.drop.routeFraction,
      pickupOffsetMeters: match.pickup.offsetMeters,
      dropOffsetMeters: match.drop.offsetMeters,
      segmentDistanceMeters: match.segmentDistanceMeters,
      requiresRoadDetourCheck: match.requiresRoadDetourCheck,
    },
    availability,
    fareQuote: {
      currency: quote.currency,
      seats: quote.seats,
      farePaise: quote.farePaise,
      rawFarePaise: quote.rawFarePaise,
      minimumFareApplied: quote.minimumFareApplied,
      commissionPaise: quote.commissionPaise,
      driverEarningPaise: quote.driverEarningPaise,
      pricingVersion: quote.pricingVersion,
      cityConfigVersion: quote.cityConfigVersion,
    },
  };
}

/**
 * Pure helper combining matched rides (E02), segment bins (E04/E05), and segment fare quotes (E03).
 * Excludes any ride lacking valid capacity bins or sufficient overlapping-bin seats.
 */
export function projectSearchResults(input: {
  matchedRides: readonly MatchedCandidateRide[];
  segmentsByRideId: ReadonlyMap<string, readonly RideCapacitySegmentDocument[]>;
  seats: number;
  clock?: Clock;
}): RideSearchResultItem[] {
  const clock = input.clock ?? systemClock;
  const projected: RideSearchResultItem[] = [];

  for (const matched of input.matchedRides) {
    const rideId = matched.ride._id.toHexString();
    const bins = input.segmentsByRideId.get(rideId);
    const availability = projectSegmentAvailability(
      bins,
      matched.match.pickup.routeFraction,
      matched.match.drop.routeFraction,
      input.seats,
    );
    if (!availability) continue;
    projected.push(buildSearchItem(matched, availability, input.seats, clock));
  }

  return projected;
}

export interface RideSearchServiceDependencies {
  candidates: CandidateSearchService;
  capacity: Pick<CapacityService, 'getSegmentsByRideIds'>;
  /** Optional server-side gender check so only verified female passengers see women-only rides. */
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  clock?: Clock;
}

export interface RideSearchService {
  search(input: RideSearchInput): Promise<RideSearchResponse>;
}

/**
 * Composes E01 candidate query, E02 route matching, E03 integer-paise fare quote, and E04/E05
 * batched segment capacity lookup into a single non-authoritative passenger search flow.
 */
export function createRideSearchService(deps: RideSearchServiceDependencies): RideSearchService {
  const { candidates, capacity, canIncludeWomenOnly } = deps;
  const clock = deps.clock ?? systemClock;

  return {
    async search(input) {
      const page = Math.max(1, input.page ?? 1);
      const limit = Math.min(MAX_SEARCH_LIMIT, Math.max(1, input.limit ?? DEFAULT_SEARCH_LIMIT));
      const includeWomenOnly = canIncludeWomenOnly
        ? await canIncludeWomenOnly(input.passengerId)
        : false;

      // Pull the bounded candidate pool once so off-route/full filtering does not produce sparse pages.
      const candidatePool = await candidates.findCandidates({
        pickup: input.pickup,
        drop: input.drop,
        departureTarget: input.departureAt,
        seats: input.seats,
        includeWomenOnly,
        page: 1,
        limit: MAX_CANDIDATE_RESULTS,
        ...(input.vehicleTypes ? { vehicleTypes: input.vehicleTypes } : {}),
        ...(input.windowMinutes === undefined ? {} : { windowMinutes: input.windowMinutes }),
        ...(input.matchRadiusMeters === undefined
          ? {}
          : { matchRadiusMeters: input.matchRadiusMeters }),
      });

      if (candidatePool.items.length === 0) {
        return {
          cityId: candidatePool.cityId,
          items: [],
          page,
          limit,
          hasMore: false,
          authoritative: false,
        };
      }

      const matchedRides = matchCandidateRides(candidatePool.items, {
        pickup: input.pickup,
        drop: input.drop,
        ...(input.matchRadiusMeters === undefined
          ? {}
          : { maxSnapDistanceMeters: input.matchRadiusMeters }),
      });

      if (matchedRides.length === 0) {
        return {
          cityId: candidatePool.cityId,
          items: [],
          page,
          limit,
          hasMore: false,
          authoritative: false,
        };
      }

      // Single batched query across all matched rides (zero N+1).
      const matchedIds = matchedRides.map((m) => m.ride._id.toHexString());
      const segmentsByRideId = await capacity.getSegmentsByRideIds(matchedIds);

      const allItems = projectSearchResults({
        matchedRides,
        segmentsByRideId,
        seats: input.seats,
        clock,
      });

      const start = (page - 1) * limit;
      const items = allItems.slice(start, start + limit);
      const hasMore = allItems.length > start + limit;

      return {
        cityId: candidatePool.cityId,
        items,
        page,
        limit,
        hasMore,
        authoritative: false,
      };
    },
  };
}
