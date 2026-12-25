import { Types } from 'mongoose';
import type { CandidateQueryInput, CandidateRepository } from '../interfaces/rides.interface.js';
import { RideModel, type RideDocument } from '../models/ride.model.js';

/** Hard upper bound on candidate rides fetched per search. */
export const MAX_CANDIDATE_RESULTS = 100;

const EARTH_RADIUS_METERS = 6_371_008.8;

/** Fields projected for candidate matching and projection. */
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

/** Creates the Mongoose-backed candidate search repository with strict projections. */
export function createCandidateRepository(): CandidateRepository {
  return {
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
}
