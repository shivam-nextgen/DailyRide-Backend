import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import type { CityConfigDto } from '../../../src/modules/city-config/city-config.service.js';
import {
  buildCandidateQuery,
  createCandidateSearchService,
  MAX_CANDIDATE_RESULTS,
  type CandidateStore,
} from '../../../src/modules/rides/candidate-search.service.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';
import type { ServiceAreaEligibilityService } from '../../../src/modules/service-areas/eligibility.service.js';
import { fixedClock } from '../../../src/utils/date.js';

const CITY_ID = '507f1f77bcf86cd799439033';
const ZONE_ID = '507f1f77bcf86cd799439044';
const DRIVER_ID = '507f1f77bcf86cd799439011';

function makeCityConfig(bikeEnabled = false): CityConfigDto {
  return {
    id: '507f1f77bcf86cd799439055',
    cityId: CITY_ID,
    countryCode: 'IN',
    stateCode: 'GJ',
    cityCode: 'SUR',
    version: 1,
    status: 'active',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    commissionPercent: 5,
    commissionBasisPoints: 500,
    minFarePaise: 2_000,
    maxDetourMeters: 5_000,
    effectiveMaxDetourMeters: 5_000,
    vehicles: {
      CAR: { enabled: true, minPricePerKmPaise: null, maxPricePerKmPaise: null },
      BIKE: { enabled: bikeEnabled, minPricePerKmPaise: null, maxPricePerKmPaise: null },
    },
    reason: 'Init',
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
}

function fakeRide(index: number): RideDocument {
  return {
    _id: new Types.ObjectId(),
    driverId: new Types.ObjectId(DRIVER_ID),
    vehicleId: new Types.ObjectId(),
    cityId: new Types.ObjectId(CITY_ID),
    cityCode: 'SUR',
    stateCode: 'GJ',
    countryCode: 'IN',
    serviceAreaId: new Types.ObjectId(ZONE_ID),
    serviceAreaVersion: 1,
    vehicleTypeCode: 'CAR',
    origin: {
      address: `Origin ${String(index)}`,
      location: { type: 'Point', coordinates: [72.84, 21.2] },
    },
    destination: { address: 'Dest', location: { type: 'Point', coordinates: [72.74, 21.11] } },
    waypoints: [],
    route: {
      encodedPolyline: 'abc',
      geometry: {
        type: 'LineString',
        coordinates: [
          [72.84, 21.2],
          [72.74, 21.11],
        ],
      },
      distanceMeters: 10_000,
      durationSeconds: 1_200,
      routeProvider: 'google',
      routeVersion: 1,
    },
    departureAt: new Date('2030-06-01T11:00:00Z'),
    expectedEndAt: new Date('2030-06-01T11:20:00Z'),
    totalPassengerSeats: 4,
    pricePerSeatFullRoutePaise: 10_000,
    pricingSnapshot: {
      cityConfigId: new Types.ObjectId(),
      cityConfigVersion: 1,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      minFarePaise: 2_000,
      commissionBasisPoints: 500,
    },
    bookingMode: 'instant',
    womenOnly: false,
    driverDetourLimitMeters: 2_000,
    rules: [],
    status: 'scheduled',
    createdAt: new Date('2030-06-01T09:00:00Z'),
    updatedAt: new Date('2030-06-01T09:00:00Z'),
  };
}

describe('buildCandidateQuery', () => {
  const now = new Date('2030-06-01T10:00:00Z');

  it('builds a bounded city/time/vehicle/geo filter and clamps past lower bound to now', () => {
    const filter = buildCandidateQuery({
      cityId: CITY_ID,
      pickup: [72.84, 21.2],
      departureTarget: new Date('2030-06-01T10:15:00Z'),
      now,
      windowMinutes: 60,
      matchRadiusMeters: 1_000,
      allowedVehicleTypes: ['CAR'],
      seats: 2,
      includeWomenOnly: false,
      excludeDriverId: DRIVER_ID,
    });
    expect(filter).not.toBeNull();
    expect(filter?.['status']).toBe('scheduled');
    expect(filter?.['vehicleTypeCode']).toEqual({ $in: ['CAR'] });
    expect(filter?.['totalPassengerSeats']).toEqual({ $gte: 2 });
    expect(filter?.['womenOnly']).toBe(false);
    expect(filter?.['departureAt']).toEqual({
      $gte: now, // clamped so past rides are excluded
      $lte: new Date('2030-06-01T11:15:00Z'),
    });
    const geo = filter?.['route.geometry'] as {
      $geoWithin: { $centerSphere: [[number, number], number] };
    };
    expect(geo.$geoWithin.$centerSphere[0]).toEqual([72.84, 21.2]);
    expect(geo.$geoWithin.$centerSphere[1]).toBeCloseTo(1_000 / 6_371_008.8, 10);
  });

  it('returns null when time window is entirely in the past or no vehicle types are allowed', () => {
    expect(
      buildCandidateQuery({
        cityId: CITY_ID,
        pickup: [72.84, 21.2],
        departureTarget: new Date('2030-06-01T08:00:00Z'),
        now,
        windowMinutes: 60,
        matchRadiusMeters: 1_000,
        allowedVehicleTypes: ['CAR'],
        seats: 1,
        includeWomenOnly: true,
      }),
    ).toBeNull();

    expect(
      buildCandidateQuery({
        cityId: CITY_ID,
        pickup: [72.84, 21.2],
        departureTarget: new Date('2030-06-01T12:00:00Z'),
        now,
        windowMinutes: 60,
        matchRadiusMeters: 1_000,
        allowedVehicleTypes: [],
        seats: 1,
        includeWomenOnly: true,
      }),
    ).toBeNull();
  });
});

describe('createCandidateSearchService', () => {
  const makeEligibility = (): ServiceAreaEligibilityService =>
    ({
      resolvePoint: jest.fn<ServiceAreaEligibilityService['resolvePoint']>().mockResolvedValue({
        cityId: CITY_ID,
        cityCode: 'SUR',
        stateCode: 'GJ',
        countryCode: 'IN',
        serviceAreaId: ZONE_ID,
        zoneCode: 'MAIN',
        serviceAreaVersion: 1,
      }),
      validatePickupDrop: jest
        .fn<ServiceAreaEligibilityService['validatePickupDrop']>()
        .mockResolvedValue({
          cityId: CITY_ID,
          pickupZone: {
            cityId: CITY_ID,
            cityCode: 'SUR',
            stateCode: 'GJ',
            countryCode: 'IN',
            serviceAreaId: ZONE_ID,
            zoneCode: 'MAIN',
            serviceAreaVersion: 1,
          },
          dropZone: {
            cityId: CITY_ID,
            cityCode: 'SUR',
            stateCode: 'GJ',
            countryCode: 'IN',
            serviceAreaId: ZONE_ID,
            zoneCode: 'MAIN',
            serviceAreaVersion: 1,
          },
        }),
    }) as unknown as ServiceAreaEligibilityService;

  it('skips DB when requested vehicle type is disabled in city config', async () => {
    const findCandidates = jest.fn<CandidateStore['findCandidates']>();
    const service = createCandidateSearchService({
      eligibility: makeEligibility(),
      getCityConfig: () => Promise.resolve(makeCityConfig(false)),
      store: { findCandidates },
      clock: fixedClock('2030-06-01T10:00:00Z'),
    });

    const result = await service.findCandidates({
      pickup: [72.84, 21.2],
      drop: [72.74, 21.11],
      departureTarget: new Date('2030-06-01T11:00:00Z'),
      seats: 1,
      vehicleTypes: ['BIKE'],
    });
    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(findCandidates).not.toHaveBeenCalled();
  });

  it('uses limit+1 fetch to report hasMore without countDocuments and enforces hard cap', async () => {
    const findCandidates = jest
      .fn<CandidateStore['findCandidates']>()
      .mockResolvedValue([fakeRide(1), fakeRide(2), fakeRide(3)]);
    const service = createCandidateSearchService({
      eligibility: makeEligibility(),
      getCityConfig: () => Promise.resolve(makeCityConfig(true)),
      store: { findCandidates },
      clock: fixedClock('2030-06-01T10:00:00Z'),
    });

    const page1 = await service.findCandidates({
      pickup: [72.84, 21.2],
      drop: [72.74, 21.11],
      departureTarget: new Date('2030-06-01T11:00:00Z'),
      seats: 1,
      limit: 2,
    });
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(findCandidates).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, limit: 3 }));

    await expect(
      service.findCandidates({
        pickup: [72.84, 21.2],
        drop: [72.74, 21.11],
        departureTarget: new Date('2030-06-01T11:00:00Z'),
        seats: 1,
        page: 2,
        limit: MAX_CANDIDATE_RESULTS,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });
  });
});
