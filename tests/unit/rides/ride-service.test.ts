import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import type { CityConfigDto } from '../../../src/modules/city-config/city-config.service.js';
import type { DriverService } from '../../../src/modules/driver/driver.service.js';
import { RideModel, type Ride, type RideDocument } from '../../../src/modules/rides/ride.model.js';
import { createRideService, type RideStore } from '../../../src/modules/rides/ride.service.js';
import type { ServiceAreaEligibilityService } from '../../../src/modules/service-areas/eligibility.service.js';
import type { VehicleService } from '../../../src/modules/vehicles/vehicle.service.js';
import type { MapsProvider } from '../../../src/services/maps/maps-provider.js';
import { asId } from '../../../src/types/ids.js';
import { fixedClock } from '../../../src/utils/date.js';
import { encodePolyline } from '../../../src/utils/route-geometry.js';

const DRIVER_ID = '507f1f77bcf86cd799439011';
const VEHICLE_ID = '507f1f77bcf86cd799439022';
const CITY_ID = '507f1f77bcf86cd799439033';
const ZONE_ID = '507f1f77bcf86cd799439044';
const CONFIG_ID = '507f1f77bcf86cd799439055';
const POLYLINE = encodePolyline([
  [72.8407, 21.2049],
  [72.7933, 21.1959],
  [72.7418, 21.1141],
]);

function makeCityConfig(overrides: Partial<CityConfigDto> = {}): CityConfigDto {
  return {
    id: CONFIG_ID,
    cityId: CITY_ID,
    countryCode: 'IN',
    stateCode: 'GJ',
    cityCode: 'SUR',
    version: 3,
    status: 'active',
    currency: 'INR',
    timezone: 'Asia/Kolkata',
    commissionPercent: 5,
    commissionBasisPoints: 500,
    minFarePaise: 2_000,
    maxDetourMeters: 5_000,
    effectiveMaxDetourMeters: 5_000,
    vehicles: {
      CAR: { enabled: true, minPricePerKmPaise: 200, maxPricePerKmPaise: 1_000 },
      BIKE: { enabled: false, minPricePerKmPaise: 100, maxPricePerKmPaise: 500 },
    },
    reason: 'Initial',
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function makeDeps() {
  const saved: Ride[] = [];
  const clock = fixedClock('2030-06-01T10:00:00Z');
  const getVerificationStatus = jest
    .fn<DriverService['getVerificationStatus']>()
    .mockResolvedValue({
      kycStatus: 'approved',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: '2030-01-01T00:00:00.000Z',
    });
  const getForRide = jest.fn<VehicleService['getForRide']>().mockResolvedValue({
    id: VEHICLE_ID,
    driverId: DRIVER_ID,
    vehicleTypeCode: 'CAR',
    status: 'approved',
    passengerSeatCapacity: 4,
    typeIsActive: true,
  });
  const computeRoute = jest.fn<MapsProvider['computeRoute']>().mockResolvedValue({
    encodedPolyline: POLYLINE,
    distanceMeters: 15_000,
    durationSeconds: 1_800,
    provider: 'google',
  });
  const validateTrip = jest.fn<ServiceAreaEligibilityService['validateTrip']>().mockResolvedValue({
    cityId: CITY_ID,
    cityCode: 'SUR',
    stateCode: 'GJ',
    countryCode: 'IN',
    serviceAreaId: ZONE_ID,
    serviceAreaVersion: 2,
    originZone: {
      cityId: CITY_ID,
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: ZONE_ID,
      zoneCode: 'MAIN',
      serviceAreaVersion: 2,
    },
    destinationZone: {
      cityId: CITY_ID,
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: ZONE_ID,
      zoneCode: 'MAIN',
      serviceAreaVersion: 2,
    },
  });
  const getCityConfig = jest
    .fn<(cityId: string) => Promise<CityConfigDto>>()
    .mockResolvedValue(makeCityConfig());
  const hasOverlappingRide = jest.fn<RideStore['hasOverlappingRide']>().mockResolvedValue(false);
  const create = jest.fn<RideStore['create']>((ride) => {
    saved.push(ride);
    const doc: RideDocument = {
      ...ride,
      _id: new Types.ObjectId('507f1f77bcf86cd799439099'),
      createdAt: clock.now(),
      updatedAt: clock.now(),
    };
    return Promise.resolve(doc);
  });
  const findOwnedById = jest.fn<RideStore['findOwnedById']>().mockResolvedValue(null);
  const listByDriver = jest
    .fn<RideStore['listByDriver']>()
    .mockResolvedValue({ docs: [], total: 0 });
  const updateOwnedIfStatus = jest.fn<RideStore['updateOwnedIfStatus']>().mockResolvedValue(null);

  return {
    service: createRideService({
      driver: { getVerificationStatus } as unknown as DriverService,
      vehicles: { getForRide } as unknown as VehicleService,
      maps: { computeRoute } as unknown as MapsProvider,
      eligibility: { validateTrip } as unknown as ServiceAreaEligibilityService,
      getCityConfig,
      store: { hasOverlappingRide, create, findOwnedById, listByDriver, updateOwnedIfStatus },
      clock,
    }),
    getVerificationStatus,
    getForRide,
    computeRoute,
    validateTrip,
    getCityConfig,
    hasOverlappingRide,
    create,
    findOwnedById,
    listByDriver,
    updateOwnedIfStatus,
    saved,
  };
}

const baseInput = {
  vehicle_id: asId<'Vehicle'>(VEHICLE_ID),
  origin: { address: 'Surat Station', location: [72.8407, 21.2049] as [number, number] },
  destination: { address: 'Surat Airport', location: [72.7418, 21.1141] as [number, number] },
  waypoints: [],
  departure_at: new Date('2030-06-01T11:00:00Z'),
  total_passenger_seats: 3,
  price_per_seat_full_route_paise: 10_000, // 15 km * [200..1000] = [3000..15000] paise
  booking_mode: 'instant' as const,
  women_only: false,
  driver_detour_limit_meters: 2_000,
  rules: ['No smoking'],
};

describe('createRideService', () => {
  it('publishes a valid ride with server-computed route, service-area and pricing snapshots', async () => {
    const { service, saved } = makeDeps();
    const view = await service.create(DRIVER_ID, baseInput);

    expect(view.status).toBe('scheduled');
    expect(view.cityCode).toBe('SUR');
    expect(view.serviceAreaVersion).toBe(2);
    expect(view.route.geometry.type).toBe('LineString');
    expect(view.route.geometry.coordinates).toHaveLength(3);
    expect(view.expectedEndAt).toBe('2030-06-01T11:30:00.000Z');
    expect(view.pricingSnapshot).toEqual({
      cityConfigId: CONFIG_ID,
      cityConfigVersion: 3,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      minFarePaise: 2_000,
      commissionBasisPoints: 500,
    });
    expect(saved).toHaveLength(1);
  });

  it('rejects drivers whose KYC is not approved', async () => {
    const { service, getVerificationStatus, create } = makeDeps();
    getVerificationStatus.mockResolvedValue({
      kycStatus: 'pending',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: null,
    });
    await expect(service.create(DRIVER_ID, baseInput)).rejects.toMatchObject({
      code: 'KYC_NOT_APPROVED',
      statusCode: 403,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects unapproved vehicles and disabled master types (Bike legal switch)', async () => {
    const { service, getForRide } = makeDeps();
    getForRide.mockResolvedValueOnce({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'CAR',
      status: 'pending',
      passengerSeatCapacity: null,
      typeIsActive: true,
    });
    await expect(service.create(DRIVER_ID, baseInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      statusCode: 403,
    });

    getForRide.mockResolvedValueOnce({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'BIKE',
      status: 'approved',
      passengerSeatCapacity: 1,
      typeIsActive: false,
    });
    await expect(
      service.create(DRIVER_ID, { ...baseInput, total_passenger_seats: 1 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
  });

  it('enforces the Bike one-passenger rule and verified Car RC capacity', async () => {
    const { service, getForRide } = makeDeps();
    getForRide.mockResolvedValueOnce({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'BIKE',
      status: 'approved',
      passengerSeatCapacity: 1,
      typeIsActive: true,
    });
    await expect(
      service.create(DRIVER_ID, { ...baseInput, total_passenger_seats: 2 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      service.create(DRIVER_ID, { ...baseInput, total_passenger_seats: 5 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });
  });

  it('rejects rides when vehicle category is disabled in the city config', async () => {
    const { service, getForRide, getCityConfig } = makeDeps();
    getForRide.mockResolvedValue({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'BIKE',
      status: 'approved',
      passengerSeatCapacity: 1,
      typeIsActive: true,
    });
    getCityConfig.mockResolvedValue(makeCityConfig()); // BIKE.enabled === false
    await expect(
      service.create(DRIVER_ID, { ...baseInput, total_passenger_seats: 1 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
  });

  it('rejects detour exceeding city max and price outside city fare band', async () => {
    const { service } = makeDeps();
    await expect(
      service.create(DRIVER_ID, { ...baseInput, driver_detour_limit_meters: 6_000 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      service.create(DRIVER_ID, { ...baseInput, price_per_seat_full_route_paise: 1_000 }),
    ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_RANGE', statusCode: 422 });

    await expect(
      service.create(DRIVER_ID, { ...baseInput, price_per_seat_full_route_paise: 20_000 }),
    ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_RANGE', statusCode: 422 });
  });

  it('rejects full-route fare below city minFarePaise (₹19.99) and accepts ₹20 when fare band is unset', async () => {
    const { service, getCityConfig } = makeDeps();
    getCityConfig.mockResolvedValue(
      makeCityConfig({
        minFarePaise: 2_000,
        vehicles: {
          CAR: { enabled: true, minPricePerKmPaise: null, maxPricePerKmPaise: null },
          BIKE: { enabled: false, minPricePerKmPaise: null, maxPricePerKmPaise: null },
        },
      }),
    );

    await expect(
      service.create(DRIVER_ID, { ...baseInput, price_per_seat_full_route_paise: 1_999 }),
    ).rejects.toMatchObject({ code: 'PRICE_OUT_OF_RANGE', statusCode: 422 });

    const created = await service.create(DRIVER_ID, {
      ...baseInput,
      price_per_seat_full_route_paise: 2_000,
    });
    expect(created.pricePerSeatFullRoutePaise).toBe(2_000);
  });

  it('rejects pickup/drop radius exceeding configured city maximums', async () => {
    const { service, getCityConfig } = makeDeps();
    getCityConfig.mockResolvedValue(
      makeCityConfig({
        effectiveMaxPickupRadiusMeters: 600,
        effectiveMaxDropRadiusMeters: 800,
      }),
    );

    await expect(
      service.create(DRIVER_ID, { ...baseInput, pickup_radius_meters: 700 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    await expect(
      service.create(DRIVER_ID, { ...baseInput, drop_radius_meters: 900 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    const created = await service.create(DRIVER_ID, {
      ...baseInput,
      pickup_radius_meters: 500,
      drop_radius_meters: 750,
    });
    expect(created.pickupRadiusMeters).toBe(500);
    expect(created.dropRadiusMeters).toBe(750);
  });

  it('rejects degenerate short routes and overlapping active rides', async () => {
    const { service, computeRoute, hasOverlappingRide } = makeDeps();
    computeRoute.mockResolvedValueOnce({
      encodedPolyline: POLYLINE,
      distanceMeters: 200,
      durationSeconds: 60,
      provider: 'google',
    });
    await expect(service.create(DRIVER_ID, baseInput)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });

    hasOverlappingRide.mockResolvedValueOnce(true);
    await expect(service.create(DRIVER_ID, baseInput)).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });
  });

  it('returns 404 RIDE_NOT_FOUND when reading another driver ride', async () => {
    const { service } = makeDeps();
    await expect(service.getMine(DRIVER_ID, '507f1f77bcf86cd799439099')).rejects.toMatchObject({
      code: 'RIDE_NOT_FOUND',
      statusCode: 404,
    });
  });

  it('supports update, pause, resume, start, complete, and cancel lifecycle rules', async () => {
    const { service, findOwnedById, updateOwnedIfStatus, hasOverlappingRide } = makeDeps();
    const rideId = '507f1f77bcf86cd799439099';
    const makeRideDoc = (overrides: Partial<RideDocument> = {}): RideDocument => ({
      _id: new Types.ObjectId(rideId),
      driverId: new Types.ObjectId(DRIVER_ID),
      vehicleId: new Types.ObjectId(VEHICLE_ID),
      cityId: new Types.ObjectId(CITY_ID),
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: new Types.ObjectId(ZONE_ID),
      serviceAreaVersion: 2,
      vehicleTypeCode: 'CAR',
      origin: { address: 'A', location: { type: 'Point', coordinates: [72.84, 21.2] } },
      destination: { address: 'B', location: { type: 'Point', coordinates: [72.74, 21.11] } },
      waypoints: [],
      route: {
        encodedPolyline: POLYLINE,
        geometry: {
          type: 'LineString',
          coordinates: [
            [72.84, 21.2],
            [72.74, 21.11],
          ],
        },
        distanceMeters: 15_000,
        durationSeconds: 1_800,
        routeProvider: 'google',
        routeVersion: 1,
      },
      departureAt: new Date('2030-06-01T10:30:00Z'), // 30 min after clock (within 60-min early-start window)
      expectedEndAt: new Date('2030-06-01T11:00:00Z'),
      totalPassengerSeats: 3,
      pricePerSeatFullRoutePaise: 10_000,
      pricingSnapshot: {
        cityConfigId: new Types.ObjectId(CONFIG_ID),
        cityConfigVersion: 3,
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
      ...overrides,
    });

    // Update succeeds while scheduled and excludes self from overlap check.
    findOwnedById.mockResolvedValueOnce(makeRideDoc());
    updateOwnedIfStatus.mockResolvedValueOnce(
      makeRideDoc({ bookingMode: 'approval', pricePerSeatFullRoutePaise: 12_000 }),
    );
    const updated = await service.update(DRIVER_ID, rideId, {
      booking_mode: 'approval',
      price_per_seat_full_route_paise: 12_000,
      departure_at: new Date('2030-06-01T12:00:00Z'),
    });
    expect(updated.bookingMode).toBe('approval');
    expect(hasOverlappingRide).toHaveBeenCalledWith(
      expect.objectContaining({ excludeRideId: rideId }),
    );

    // Reject edit once started.
    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'started' }));
    await expect(service.update(DRIVER_ID, rideId, { women_only: true })).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    // Pause -> Resume.
    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'scheduled' }));
    updateOwnedIfStatus.mockResolvedValueOnce(makeRideDoc({ status: 'paused' }));
    expect((await service.pause(DRIVER_ID, rideId)).status).toBe('paused');

    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'paused' }));
    updateOwnedIfStatus.mockResolvedValueOnce(makeRideDoc({ status: 'scheduled' }));
    expect((await service.resume(DRIVER_ID, rideId)).status).toBe('scheduled');

    // Early start blocked (>60 min before departure).
    findOwnedById.mockResolvedValueOnce(
      makeRideDoc({ departureAt: new Date('2030-06-01T13:00:00Z') }),
    );
    await expect(service.start(DRIVER_ID, rideId)).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    // Start -> Complete.
    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'scheduled' }));
    updateOwnedIfStatus.mockResolvedValueOnce(
      makeRideDoc({ status: 'started', startedAt: new Date('2030-06-01T10:00:00Z') }),
    );
    expect((await service.start(DRIVER_ID, rideId)).status).toBe('started');

    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'started' }));
    updateOwnedIfStatus.mockResolvedValueOnce(
      makeRideDoc({ status: 'completed', endedAt: new Date('2030-06-01T10:00:00Z') }),
    );
    expect((await service.complete(DRIVER_ID, rideId)).status).toBe('completed');

    // Cancel stores driver attribution + reason.
    findOwnedById.mockResolvedValueOnce(makeRideDoc({ status: 'scheduled' }));
    updateOwnedIfStatus.mockResolvedValueOnce(
      makeRideDoc({
        status: 'cancelled',
        cancelledBy: 'driver',
        cancelReason: 'Car puncture',
        endedAt: new Date('2030-06-01T10:00:00Z'),
      }),
    );
    const cancelled = await service.cancel(DRIVER_ID, rideId, 'Car puncture');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelledBy).toBe('driver');
    expect(cancelled.cancelReason).toBe('Car puncture');
  });
});

describe('RideModel invariants', () => {
  it('enforces Bike == 1 seat at the schema validation level', async () => {
    const ride = new RideModel({
      driverId: new Types.ObjectId(DRIVER_ID),
      vehicleId: new Types.ObjectId(VEHICLE_ID),
      cityId: new Types.ObjectId(CITY_ID),
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: new Types.ObjectId(ZONE_ID),
      serviceAreaVersion: 1,
      vehicleTypeCode: 'BIKE',
      origin: {
        address: 'A',
        location: { type: 'Point', coordinates: [72.84, 21.2] },
      },
      destination: {
        address: 'B',
        location: { type: 'Point', coordinates: [72.74, 21.11] },
      },
      route: {
        encodedPolyline: POLYLINE,
        geometry: {
          type: 'LineString',
          coordinates: [
            [72.84, 21.2],
            [72.74, 21.11],
          ],
        },
        distanceMeters: 15_000,
        durationSeconds: 1_800,
        routeProvider: 'google',
        routeVersion: 1,
      },
      departureAt: new Date('2030-06-01T11:00:00Z'),
      expectedEndAt: new Date('2030-06-01T11:30:00Z'),
      totalPassengerSeats: 2,
      pricePerSeatFullRoutePaise: 5_000,
      pricingSnapshot: {
        cityConfigId: new Types.ObjectId(CONFIG_ID),
        cityConfigVersion: 1,
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        minFarePaise: 2_000,
        commissionBasisPoints: 500,
      },
      bookingMode: 'instant',
    });
    await expect(ride.validate()).rejects.toThrow(/bike ride carries exactly one passenger/i);
  });
});
