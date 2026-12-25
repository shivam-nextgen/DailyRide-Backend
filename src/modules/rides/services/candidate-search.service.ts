import { AppError } from '@/errors/app-error.js';
import type { VehicleTypeCode } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import { isValidLngLat } from '@/utils/route-geometry.js';
import type {
  CandidateSearchDependencies,
  CandidateSearchInput,
  CandidateSearchService,
} from '../interfaces/rides.interface.js';
import {
  buildCandidateQuery,
  createCandidateRepository,
  MAX_CANDIDATE_RESULTS,
} from '../repositories/candidate-search.repository.js';

/** Default corridor radius around pickup/drop (meters). */
export const DEFAULT_MATCH_RADIUS_METERS = 1_000;
export const MAX_MATCH_RADIUS_METERS = 10_000;
/** Default half-window around desired departure time (`target +/- 60 min`). */
export const DEFAULT_TIME_WINDOW_MINUTES = 60;
export const MAX_TIME_WINDOW_MINUTES = 240;
export const DEFAULT_CANDIDATE_LIMIT = 20;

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

/**
 * Creates the candidate search service that resolves city eligibility, enabled vehicle categories,
 * and bounded MongoDB geo/time queries.
 */
export function createCandidateSearchService(
  deps: CandidateSearchDependencies,
): CandidateSearchService {
  const { eligibility, getCityConfig } = deps;
  const repository = deps.repository ?? deps.store ?? createCandidateRepository();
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
      const docs = await repository.findCandidates({ filter, skip: bounds.skip, limit: fetchSize });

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
      if (!repository.explain) {
        throw new Error('Candidate repository does not implement explain');
      }
      return repository.explain(filter);
    },
  };
}
