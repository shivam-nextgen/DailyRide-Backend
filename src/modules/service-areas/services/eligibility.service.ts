import { AppError } from '@/errors/app-error.js';
import { filterActiveCityIds as defaultCatalogFilterActiveCityIds } from '@/modules/catalog/index.js';
import { isObjectIdString } from '@/types/ids.js';
import {
  buildRouteIndex,
  isValidLngLat,
  pointAtFraction,
  type LngLat,
} from '@/utils/route-geometry.js';
import type {
  EligibilityDependencies,
  EligibleZoneMatch,
  ServiceAreaEligibilityService,
  ServiceAreaSummary,
} from '../interfaces/service-area.interface.js';
import { locateServiceArea } from './service-area.service.js';

const DEFAULT_MAX_ROUTE_SAMPLES = 8;

function toMatch(zone: ServiceAreaSummary): EligibleZoneMatch {
  return {
    cityId: zone.cityId,
    cityCode: zone.cityCode,
    stateCode: zone.stateCode,
    countryCode: zone.countryCode,
    serviceAreaId: zone.id,
    zoneCode: zone.zoneCode,
    serviceAreaVersion: zone.version,
  };
}

function assertPoint(point: LngLat, field: string): [number, number] {
  if (!isValidLngLat(point)) {
    throw new AppError('VALIDATION_ERROR', `Invalid ${field} coordinates.`, {
      errors: [{ path: field, message: 'Coordinates must be valid [longitude, latitude]' }],
    });
  }
  return [point[0], point[1]];
}

/**
 * Computes evenly spaced interior fractions `(1..n)/(n+1)` along a route, capped to `maxSamples`.
 * Origin (`0`) and destination (`1`) are validated separately, so sampling skips endpoints.
 */
export function sampleInteriorFractions(
  totalMeters: number,
  maxSamples = DEFAULT_MAX_ROUTE_SAMPLES,
): number[] {
  if (!Number.isInteger(maxSamples) || maxSamples < 0) {
    throw new RangeError('maxSamples must be a non-negative integer');
  }
  if (maxSamples === 0 || totalMeters <= 500) return [];
  const desired = Math.max(1, Math.min(maxSamples, Math.floor(totalMeters / 2_000)));
  const fractions: number[] = [];
  for (let i = 1; i <= desired; i += 1) {
    fractions.push(i / (desired + 1));
  }
  return fractions;
}

/**
 * Creates the service enforcing all-India city and polygon service-area eligibility rules
 * for ride origin/destination/corridor and passenger pickup/drop points.
 */
export function createServiceAreaEligibilityService(
  deps: EligibilityDependencies = {},
): ServiceAreaEligibilityService {
  const locateZones = deps.locateZones ?? ((input) => locateServiceArea(input));
  const filterActiveCityIds = deps.filterActiveCityIds ?? defaultCatalogFilterActiveCityIds;

  async function resolvePoint(
    point: LngLat,
    options: { cityId?: string; field?: string } = {},
  ): Promise<EligibleZoneMatch> {
    const field = options.field ?? 'location';
    const coords = assertPoint(point, field);
    if (options.cityId !== undefined && !isObjectIdString(options.cityId)) {
      throw new AppError('OUT_OF_SERVICE_AREA', 'This city is not currently active.', {
        errors: [{ path: field, message: 'Outside active service area' }],
      });
    }

    const candidates = await locateZones({
      point: coords,
      ...(options.cityId ? { cityId: options.cityId } : {}),
    });
    if (candidates.length === 0) {
      throw new AppError(
        'OUT_OF_SERVICE_AREA',
        `The ${field} location is outside our active service area.`,
        { errors: [{ path: field, message: 'Outside active service area' }] },
      );
    }

    const activeCities = await filterActiveCityIds(candidates.map((zone) => zone.cityId));
    const eligible = candidates.find((zone) => activeCities.has(zone.cityId));
    if (!eligible) {
      throw new AppError('OUT_OF_SERVICE_AREA', 'Service in this city is not currently active.', {
        errors: [{ path: field, message: 'City is inactive' }],
      });
    }
    return toMatch(eligible);
  }

  return {
    resolvePoint,

    async validateTrip({ origin, destination, routePoints, maxRouteSamples }) {
      const [originZone, destinationZone] = await Promise.all([
        resolvePoint(origin, { field: 'origin' }),
        resolvePoint(destination, { field: 'destination' }),
      ]);

      if (originZone.cityId !== destinationZone.cityId) {
        throw new AppError(
          'OUT_OF_SERVICE_AREA',
          'Origin and destination must be within the same active city.',
          {
            errors: [
              {
                path: 'destination',
                message: 'Destination is in a different city than origin',
              },
            ],
          },
        );
      }

      if (routePoints && routePoints.length >= 2) {
        const index = buildRouteIndex(routePoints);
        const fractions = sampleInteriorFractions(
          index.totalMeters,
          maxRouteSamples ?? DEFAULT_MAX_ROUTE_SAMPLES,
        );
        if (fractions.length > 0) {
          const checks = await Promise.all(
            fractions.map(async (fraction) => {
              const sample = pointAtFraction(index, fraction);
              const zones = await locateZones({ point: sample, cityId: originZone.cityId });
              return { fraction, inside: zones.length > 0 };
            }),
          );
          const outside = checks.find((check) => !check.inside);
          if (outside) {
            throw new AppError(
              'OUT_OF_SERVICE_AREA',
              'The route passes outside the active service area.',
              {
                errors: [
                  {
                    path: 'route',
                    message: 'Route leaves active service area',
                    fraction: Number(outside.fraction.toFixed(4)),
                  },
                ],
              },
            );
          }
        }
      }

      return {
        cityId: originZone.cityId,
        cityCode: originZone.cityCode,
        stateCode: originZone.stateCode,
        countryCode: originZone.countryCode,
        originZone,
        destinationZone,
        serviceAreaId: originZone.serviceAreaId,
        serviceAreaVersion: originZone.serviceAreaVersion,
      };
    },

    async validatePickupDrop({ pickup, drop, expectedCityId }) {
      if (!isObjectIdString(expectedCityId)) {
        throw new AppError('OUT_OF_SERVICE_AREA', 'This city is not currently active.', {
          errors: [{ path: 'cityId', message: 'Invalid or inactive city' }],
        });
      }
      const activeCities = await filterActiveCityIds([expectedCityId]);
      if (!activeCities.has(expectedCityId)) {
        throw new AppError('OUT_OF_SERVICE_AREA', 'Service in this city is not currently active.', {
          errors: [{ path: 'cityId', message: 'City is inactive' }],
        });
      }
      const [pickupZone, dropZone] = await Promise.all([
        resolvePoint(pickup, { cityId: expectedCityId, field: 'pickup' }),
        resolvePoint(drop, { cityId: expectedCityId, field: 'drop' }),
      ]);
      return { cityId: expectedCityId, pickupZone, dropZone };
    },
  };
}
