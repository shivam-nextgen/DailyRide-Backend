import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { VehicleTypeCode } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { isValidLngLat, type LngLat } from '../../utils/route-geometry.js';
import type { CityConfigDto } from '../city-config/city-config.service.js';
import type { ServiceAreaEligibilityService } from '../service-areas/eligibility.service.js';
import { RideModel, type RideDocument } from './ride.model.js';

/** Default corridor radius around pickup/drop (matches architecture doc section 5.5). */
export const DEFAULT_MATCH_RADIUS_METERS = 1_000;
export const MAX_MATCH_RADIUS_METERS = 10_000;
/** Default half-window around desired departure time (`target ± 60 min`). */
export const DEFAULT_TIME_WINDOW_MINUTES = 60;
export const MAX_TIME_WINDOW_MINUTES = 240;
/** Hard upper bound on candidate rides fetched per search (section 6.2). */
export const MAX_CANDIDATE_RESULTS = 100;
export const DEFAULT_CANDIDATE_LIMIT = 20;

const EARTH_RADIUS_METERS = 6_371_008.8;

/** Fields projected for candidate matching (E02/E03/E06). */
export const CANDIDATE_PROJECTION = {
  driverId: 1,
  vehicleId: 1,
  cityId: 1,
  cityCode: 1,
  stateCode: 1,
  countryCode: 1,
  serviceAreaId: 1,
  serviceAreaVersion: 1,
  vehicleTypeCode: 1,
  origin: 1,
  destination: 1,
  route: 1,
  departureAt: 1,
  expectedEndAt: 1,
  totalPassengerSeats: 1,
  pricePerSeatFullRoutePaise: 1,
  pricingSnapshot: 1,
  bookingMode: 1,
  womenOnly: 1,
  driverDetourLimitMeters: 1,
  rules: 1,
  status: 1,
  createdAt: 1,
  updatedAt: 1,
} as const;

export interface CandidateQueryInput {
  cityId: string;
  pickup: LngLat;
  departureTarget: Date;
  now: Date;
  windowMinutes: number;
  matchRadiusMeters: number;
  allowedVehicleTypes: readonly VehicleTypeCode[];
  seats: number;
  includeWomenOnly: boolean;
  excludeDriverId?: string | undefined;
}

/**
 * Pure MongoDB filter builder for route candidate search.
 *
 * Uses `$geoWithin: { $centerSphere }` rather than `$near` so MongoDB can freely choose between
 * `cityId_status_departureAt` and `routeGeometry_2dsphere`, keep deterministic `{ departureAt, _id }`
 * sorting, and avoid implicit distance-sort overhead.
 *
 * Returns `null` when no ride can possibly match (window entirely in the past or zero allowed types),
 * letting callers skip the database query altogether.
 */
export function buildCandidateQuery(input: CandidateQueryInput): Record<string, unknown> | null {
  if (input.allowedVehicleTypes.length === 0) return null;

  const windowMs = input.windowMinutes * 60_000;
  const toTime = new Date(input.departureTarget.getTime() + windowMs);
  if (toTime.getTime() < input.now.getTime()) return null;

  const fromTime = new Date(
    Math.max(input.now.getTime(), input.departureTarget.getTime() - windowMs),
  );
  const radiusRadians = input.matchRadiusMeters / EARTH_RADIUS_METERS;

  return {
    cityId: new Types.ObjectId(input.cityId),
    status: 'scheduled',
    departureAt: { $gte: fromTime, $lte: toTime },
    vehicleTypeCode: { $in: [...input.allowedVehicleTypes] },
    totalPassengerSeats: { $gte: input.seats },
    ...(input.excludeDriverId
      ? { driverId: { $ne: new Types.ObjectId(input.excludeDriverId) } }
      : {}),
    ...(input.includeWomenOnly ? {} : { womenOnly: false }),
    'route.geometry': {
      $geoWithin: {
        $centerSphere: [[input.pickup[0], input.pickup[1]], radiusRadians],
      },
    },
  };
}

export interface CandidateSearchInput {
  pickup: LngLat;
  drop: LngLat;
  departureTarget: Date;
  seats: number;
  vehicleTypes?: readonly VehicleTypeCode[];
  windowMinutes?: number;
  matchRadiusMeters?: number;
  includeWomenOnly?: boolean;
  excludeDriverId?: string;
  page?: number;
  limit?: number;
}

export interface CandidateSearchResult {
  cityId: string;
  items: RideDocument[];
  page: number;
  limit: number;
  hasMore: boolean;
}

export interface CandidateStore {
  findCandidates(input: {
    filter: Record<string, unknown>;
    skip: number;
    limit: number;
  }): Promise<RideDocument[]>;
  explain?(filter: Record<string, unknown>): Promise<unknown>;
}

const defaultCandidateStore: CandidateStore = {
  async findCandidates({ filter, skip, limit }) {
    return (await RideModel.find(filter)
      .select(CANDIDATE_PROJECTION)
      .sort({ departureAt: 1, _id: 1 })
      .skip(skip)
      .limit(limit)
      .lean()) as unknown as RideDocument[];
  },

  async explain(filter) {
    return RideModel.find(filter)
      .select(CANDIDATE_PROJECTION)
      .sort({ departureAt: 1, _id: 1 })
      .limit(MAX_CANDIDATE_RESULTS)
      .explain('executionStats');
  },
};

export interface CandidateSearchDependencies {
  eligibility: ServiceAreaEligibilityService;
  getCityConfig: (cityId: string) => Promise<CityConfigDto>;
  store?: CandidateStore;
  clock?: Clock;
}

export interface CandidateSearchService {
  /**
   * Returns bounded, non-authoritative ride candidates matching city, time window, enabled vehicle
   * categories, passenger seat upper bound, and pickup corridor. Route-fraction direction checks
   * (E02), segment fares (E03) and segment availability (E06) layer on top.
   */
  findCandidates(input: CandidateSearchInput): Promise<CandidateSearchResult>;
  /** Runs MongoDB `explain('executionStats')` for query-plan verification. */
  explainCandidates(input: CandidateSearchInput): Promise<unknown>;
}

function assertSearchBounds(input: CandidateSearchInput): {
  windowMinutes: number;
  matchRadiusMeters: number;
  page: number;
  limit: number;
  skip: number;
} {
  if (!isValidLngLat(input.pickup) || !isValidLngLat(input.drop)) {
    throw new AppError('VALIDATION_ERROR', 'Invalid pickup or drop coordinates.');
  }
  if (!Number.isInteger(input.seats) || input.seats < 1 || input.seats > 8) {
    throw new AppError('VALIDATION_ERROR', 'Requested seats must be an integer between 1 and 8.');
  }
  const windowMinutes = input.windowMinutes ?? DEFAULT_TIME_WINDOW_MINUTES;
  if (
    !Number.isInteger(windowMinutes) ||
    windowMinutes < 5 ||
    windowMinutes > MAX_TIME_WINDOW_MINUTES
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      `windowMinutes must be an integer between 5 and ${String(MAX_TIME_WINDOW_MINUTES)}.`,
    );
  }
  const matchRadiusMeters = input.matchRadiusMeters ?? DEFAULT_MATCH_RADIUS_METERS;
  if (
    !Number.isInteger(matchRadiusMeters) ||
    matchRadiusMeters < 100 ||
    matchRadiusMeters > MAX_MATCH_RADIUS_METERS
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      `matchRadiusMeters must be an integer between 100 and ${String(MAX_MATCH_RADIUS_METERS)}.`,
    );
  }
  const page = input.page ?? 1;
  const limit = Math.min(input.limit ?? DEFAULT_CANDIDATE_LIMIT, MAX_CANDIDATE_RESULTS);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1) {
    throw new AppError('VALIDATION_ERROR', 'Invalid pagination parameters.');
  }
  const skip = (page - 1) * limit;
  if (skip >= MAX_CANDIDATE_RESULTS) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Candidate search offset cannot exceed ${String(MAX_CANDIDATE_RESULTS)} items.`,
    );
  }
  return { windowMinutes, matchRadiusMeters, page, limit, skip };
}

export function createCandidateSearchService(
  deps: CandidateSearchDependencies,
): CandidateSearchService {
  const { eligibility, getCityConfig } = deps;
  const store = deps.store ?? defaultCandidateStore;
  const clock = deps.clock ?? systemClock;

  async function resolveFilter(input: CandidateSearchInput) {
    const bounds = assertSearchBounds(input);
    const pickupZone = await eligibility.resolvePoint(input.pickup, { field: 'pickup' });
    await eligibility.validatePickupDrop({
      pickup: input.pickup,
      drop: input.drop,
      expectedCityId: pickupZone.cityId,
    });
    const cityConfig = await getCityConfig(pickupZone.cityId);

    const requestedTypes: readonly VehicleTypeCode[] =
      input.vehicleTypes && input.vehicleTypes.length > 0
        ? input.vehicleTypes
        : Object.keys(cityConfig.vehicles);
    const allowedVehicleTypes = requestedTypes.filter(
      (code) => cityConfig.vehicles[code]?.enabled === true,
    );

    const filter = buildCandidateQuery({
      cityId: pickupZone.cityId,
      pickup: input.pickup,
      departureTarget: input.departureTarget,
      now: clock.now(),
      windowMinutes: bounds.windowMinutes,
      matchRadiusMeters: bounds.matchRadiusMeters,
      allowedVehicleTypes,
      seats: input.seats,
      includeWomenOnly: input.includeWomenOnly ?? false,
      excludeDriverId: input.excludeDriverId,
    });
    return { cityId: pickupZone.cityId, bounds, filter };
  }

  return {
    async findCandidates(input) {
      const { cityId, bounds, filter } = await resolveFilter(input);
      if (!filter) {
        return { cityId, items: [], page: bounds.page, limit: bounds.limit, hasMore: false };
      }

      // Fetch `limit + 1` (never exceeding the hard candidate cap + 1) to compute `hasMore`
      // without issuing an expensive separate geo `countDocuments` scan.
      const remainingCap = Math.max(1, MAX_CANDIDATE_RESULTS - bounds.skip);
      const fetchSize = Math.min(bounds.limit + 1, remainingCap + 1);
      const docs = await store.findCandidates({ filter, skip: bounds.skip, limit: fetchSize });

      const hasMore =
        docs.length > bounds.limit && bounds.skip + bounds.limit < MAX_CANDIDATE_RESULTS;
      return {
        cityId,
        items: docs.slice(0, bounds.limit),
        page: bounds.page,
        limit: bounds.limit,
        hasMore,
      };
    },

    async explainCandidates(input) {
      const { filter } = await resolveFilter(input);
      if (!filter) return null;
      if (!store.explain) {
        throw new Error('Candidate store does not implement explain');
      }
      return store.explain(filter);
    },
  };
}
