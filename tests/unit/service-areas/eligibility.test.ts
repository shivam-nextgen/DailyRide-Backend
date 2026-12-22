import { jest } from '@jest/globals';
import {
  createServiceAreaEligibilityService,
  sampleInteriorFractions,
} from '../../../src/modules/service-areas/eligibility.service.js';
import type { ServiceAreaSummary } from '../../../src/modules/service-areas/service-area.service.js';
import type { LngLat } from '../../../src/utils/route-geometry.js';

const SURAT_CITY_ID = '507f1f77bcf86cd799439011';
const AHMEDABAD_CITY_ID = '507f1f77bcf86cd799439012';

function zone(overrides: Partial<ServiceAreaSummary> = {}): ServiceAreaSummary {
  return {
    id: '507f1f77bcf86cd7994390aa',
    cityId: SURAT_CITY_ID,
    countryCode: 'IN',
    stateCode: 'GJ',
    cityCode: 'SUR',
    zoneCode: 'MAIN',
    name: 'Surat Main',
    version: 2,
    status: 'active',
    boundaryHash: 'abc',
    vertexCount: 100,
    polygonCount: 1,
    areaKm2: 320,
    bbox: [72.7, 21.05, 72.95, 21.3],
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('sampleInteriorFractions', () => {
  it('skips sampling for very short routes or zero limit', () => {
    expect(sampleInteriorFractions(300)).toEqual([]);
    expect(sampleInteriorFractions(10_000, 0)).toEqual([]);
  });

  it('produces evenly spaced interior fractions capped at maxSamples', () => {
    expect(sampleInteriorFractions(4_000, 8)).toEqual([1 / 3, 2 / 3]);
    expect(sampleInteriorFractions(500_000, 5)).toHaveLength(5);
    expect(sampleInteriorFractions(500_000, 5).every((f) => f > 0 && f < 1)).toBe(true);
  });
});

describe('createServiceAreaEligibilityService', () => {
  const suratOrigin: LngLat = [72.84, 21.2];
  const suratDest: LngLat = [72.77, 21.14];
  const ahmedabadPoint: LngLat = [72.57, 23.02];

  it('accepts origin and destination across two zones of the same active city', async () => {
    const locateZones = jest.fn(({ point }: { point: LngLat }) =>
      Promise.resolve(
        point[0] > 72.8
          ? [zone({ id: '507f1f77bcf86cd7994390a1', zoneCode: 'EAST', version: 1 })]
          : [zone({ id: '507f1f77bcf86cd7994390a2', zoneCode: 'WEST', version: 3 })],
      ),
    );
    const service = createServiceAreaEligibilityService({
      locateZones,
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });

    const result = await service.validateTrip({ origin: suratOrigin, destination: suratDest });
    expect(result.cityId).toBe(SURAT_CITY_ID);
    expect(result.cityCode).toBe('SUR');
    expect(result.originZone.zoneCode).toBe('EAST');
    expect(result.destinationZone.zoneCode).toBe('WEST');
    expect(result.serviceAreaVersion).toBe(1);
  });

  it('rejects coordinates outside every active zone with 422 OUT_OF_SERVICE_AREA', async () => {
    const service = createServiceAreaEligibilityService({
      locateZones: () => Promise.resolve([]),
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });
    await expect(service.resolvePoint([70.0, 20.0], { field: 'pickup' })).rejects.toMatchObject({
      code: 'OUT_OF_SERVICE_AREA',
      statusCode: 422,
    });
  });

  it('rejects a point whose zone exists but whose parent city is inactive', async () => {
    const service = createServiceAreaEligibilityService({
      locateZones: () => Promise.resolve([zone()]),
      filterActiveCityIds: () => Promise.resolve(new Set()),
    });
    await expect(service.resolvePoint(suratOrigin)).rejects.toMatchObject({
      code: 'OUT_OF_SERVICE_AREA',
      statusCode: 422,
    });
  });

  it('rejects trips whose origin and destination lie in different active cities (multi-city)', async () => {
    const service = createServiceAreaEligibilityService({
      locateZones: ({ point }) =>
        Promise.resolve(
          point[1] > 22
            ? [zone({ cityId: AHMEDABAD_CITY_ID, cityCode: 'AMD', zoneCode: 'MAIN' })]
            : [zone({ cityId: SURAT_CITY_ID, cityCode: 'SUR', zoneCode: 'MAIN' })],
        ),
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID, AHMEDABAD_CITY_ID])),
    });

    await expect(
      service.validateTrip({ origin: suratOrigin, destination: ahmedabadPoint }),
    ).rejects.toMatchObject({
      code: 'OUT_OF_SERVICE_AREA',
      statusCode: 422,
    });
  });

  it('rejects a route that leaves the active service area at an interior point', async () => {
    const locateZones = jest.fn(({ point }: { point: LngLat }) =>
      // Middle of the route dips south outside the polygon (lat < 21.17).
      Promise.resolve(point[1] < 21.17 ? [] : [zone()]),
    );
    const service = createServiceAreaEligibilityService({
      locateZones,
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });

    await expect(
      service.validateTrip({
        origin: [72.84, 21.2],
        destination: [72.74, 21.2],
        routePoints: [
          [72.84, 21.2],
          [72.79, 21.1], // dips outside
          [72.74, 21.2],
        ],
        maxRouteSamples: 4,
      }),
    ).rejects.toMatchObject({
      code: 'OUT_OF_SERVICE_AREA',
      statusCode: 422,
    });
  });

  it('bounds interior route lookups regardless of polyline vertex count', async () => {
    const locateZones = jest.fn(() => Promise.resolve([zone()]));
    const service = createServiceAreaEligibilityService({
      locateZones,
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });
    const denseRoute: LngLat[] = Array.from({ length: 200 }, (_, i) => [
      72.74 + (i / 199) * 0.1,
      21.2,
    ]);

    await service.validateTrip({
      origin: denseRoute[0]!,
      destination: denseRoute[denseRoute.length - 1]!,
      routePoints: denseRoute,
      maxRouteSamples: 5,
    });
    // 2 calls for origin/destination + at most 5 interior route samples.
    expect(locateZones).toHaveBeenCalledTimes(7);
  });

  it('validates passenger pickup and drop against the ride city only', async () => {
    const service = createServiceAreaEligibilityService({
      locateZones: ({ cityId }) => Promise.resolve(cityId === SURAT_CITY_ID ? [zone()] : []),
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });

    const ok = await service.validatePickupDrop({
      pickup: suratOrigin,
      drop: suratDest,
      expectedCityId: SURAT_CITY_ID,
    });
    expect(ok.cityId).toBe(SURAT_CITY_ID);

    await expect(
      service.validatePickupDrop({
        pickup: suratOrigin,
        drop: ahmedabadPoint,
        expectedCityId: AHMEDABAD_CITY_ID,
      }),
    ).rejects.toMatchObject({ code: 'OUT_OF_SERVICE_AREA', statusCode: 422 });
  });

  it('rejects invalid coordinates with 422 VALIDATION_ERROR', async () => {
    const service = createServiceAreaEligibilityService({
      locateZones: () => Promise.resolve([zone()]),
      filterActiveCityIds: () => Promise.resolve(new Set([SURAT_CITY_ID])),
    });
    await expect(service.resolvePoint([200, 21.2], { field: 'origin' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
  });
});
