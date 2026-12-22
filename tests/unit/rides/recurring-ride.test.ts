import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { AppError } from '../../../src/errors/app-error.js';
import type { CityConfigDto } from '../../../src/modules/city-config/city-config.service.js';
import type { DriverService } from '../../../src/modules/driver/driver.service.js';
import type { RecurringRideDocument } from '../../../src/modules/rides/recurring-ride.model.js';
import {
  createRecurringRideService,
  type RecurringRideStore,
} from '../../../src/modules/rides/recurring-ride.service.js';
import { createRecurringRideBodySchema } from '../../../src/modules/rides/recurring-ride.validation.js';
import type { ServiceAreaEligibilityService } from '../../../src/modules/service-areas/eligibility.service.js';
import type { VehicleService } from '../../../src/modules/vehicles/vehicle.service.js';
import type { MapsProvider } from '../../../src/services/maps/maps-provider.js';
import { fixedClock } from '../../../src/utils/date.js';
import { encodePolyline } from '../../../src/utils/route-geometry.js';

const DRIVER_ID = '507f1f77bcf86cd799439011';
const VEHICLE_ID = '507f1f77bcf86cd799439022';
const CITY_ID = '507f1f77bcf86cd799439033';
const TEMPLATE_ID = '507f1f77bcf86cd799439088';
const POLYLINE = encodePolyline([
  [72.8407, 21.2049],
  [72.7418, 21.1141],
]);

function makeDeps(seenOccurrences = new Set<string>()) {
  const clock = fixedClock('2026-12-22T02:00:00Z'); // 07:30 IST on Tue 2026-12-22
  const getVerificationStatus = jest
    .fn<DriverService['getVerificationStatus']>()
    .mockResolvedValue({
      kycStatus: 'approved',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: '2026-01-01T00:00:00.000Z',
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
    serviceAreaId: '507f1f77bcf86cd799439044',
    serviceAreaVersion: 1,
    originZone: {
      cityId: CITY_ID,
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: '507f1f77bcf86cd799439044',
      zoneCode: 'MAIN',
      serviceAreaVersion: 1,
    },
    destinationZone: {
      cityId: CITY_ID,
      cityCode: 'SUR',
      stateCode: 'GJ',
      countryCode: 'IN',
      serviceAreaId: '507f1f77bcf86cd799439044',
      zoneCode: 'MAIN',
      serviceAreaVersion: 1,
    },
  });
  const cityConfig: CityConfigDto = {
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
      CAR: { enabled: true, minPricePerKmPaise: 200, maxPricePerKmPaise: 1_000 },
      BIKE: { enabled: false, minPricePerKmPaise: null, maxPricePerKmPaise: null },
    },
    reason: 'Initial',
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    createdAt: new Date('2026-01-01T00:00:00Z'),
  };
  const store: RecurringRideStore = {
    create: jest.fn<RecurringRideStore['create']>((doc) =>
      Promise.resolve({
        ...doc,
        _id: new Types.ObjectId(TEMPLATE_ID),
        createdAt: clock.now(),
        updatedAt: clock.now(),
      }),
    ),
    existsOccurrence: (key) => Promise.resolve(seenOccurrences.has(key)),
  };
  return {
    service: createRecurringRideService({
      driver: { getVerificationStatus } as unknown as DriverService,
      vehicles: { getForRide } as unknown as VehicleService,
      maps: { computeRoute } as unknown as MapsProvider,
      eligibility: { validateTrip } as unknown as ServiceAreaEligibilityService,
      getCityConfig: () => Promise.resolve(cityConfig),
      store,
      clock,
    }),
    getForRide,
  };
}

describe('createRecurringRideBodySchema', () => {
  it('deduplicates and sorts days_of_week and defaults timezone to Asia/Kolkata', () => {
    const parsed = createRecurringRideBodySchema.parse({
      vehicle_id: VEHICLE_ID,
      origin: { address: 'Station', location: [72.84, 21.2] },
      destination: { address: 'Airport', location: [72.74, 21.11] },
      days_of_week: [5, 1, 5, 3],
      local_time: '09:00',
      start_date: '2026-12-22',
      end_date: '2027-01-22',
      total_passenger_seats: 3,
      price_per_seat_full_route_paise: 10_000,
      booking_mode: 'instant',
    });
    expect(parsed.days_of_week).toEqual([1, 3, 5]);
    expect(parsed.timezone).toBe('Asia/Kolkata');
  });

  it('rejects end_date before start_date, span > 90 days, invalid timezone, and bad time', () => {
    const base = {
      vehicle_id: VEHICLE_ID,
      origin: { address: 'Station', location: [72.84, 21.2] },
      destination: { address: 'Airport', location: [72.74, 21.11] },
      days_of_week: [1],
      local_time: '09:00',
      start_date: '2026-12-22',
      end_date: '2026-12-21',
      total_passenger_seats: 2,
      price_per_seat_full_route_paise: 5_000,
      booking_mode: 'instant',
    };
    expect(createRecurringRideBodySchema.safeParse(base).success).toBe(false);
    expect(
      createRecurringRideBodySchema.safeParse({ ...base, end_date: '2027-05-01' }).success,
    ).toBe(false);
    expect(
      createRecurringRideBodySchema.safeParse({
        ...base,
        end_date: '2026-12-30',
        timezone: 'IST',
      }).success,
    ).toBe(false);
    expect(
      createRecurringRideBodySchema.safeParse({
        ...base,
        end_date: '2026-12-30',
        local_time: '25:00',
      }).success,
    ).toBe(false);
  });
});

describe('createRecurringRideService', () => {
  it('generates occurrences idempotently across repeated runs and skips duplicate/conflict errors', async () => {
    const createdKeys = new Set<string>();
    const { service } = makeDeps(createdKeys);
    const template: RecurringRideDocument = {
      _id: new Types.ObjectId(TEMPLATE_ID),
      driverId: new Types.ObjectId(DRIVER_ID),
      vehicleId: new Types.ObjectId(VEHICLE_ID),
      cityId: new Types.ObjectId(CITY_ID),
      vehicleTypeCode: 'CAR',
      template: {
        origin: { address: 'A', location: { type: 'Point', coordinates: [72.84, 21.2] } },
        destination: { address: 'B', location: { type: 'Point', coordinates: [72.74, 21.11] } },
        waypoints: [],
        totalPassengerSeats: 3,
        pricePerSeatFullRoutePaise: 10_000,
        bookingMode: 'instant',
        womenOnly: false,
        driverDetourLimitMeters: 1_000,
        rules: [],
      },
      daysOfWeek: [2, 3, 4], // Tue, Wed, Thu
      localTime: '09:00',
      startDate: '2026-12-22',
      endDate: '2026-12-25',
      timezone: 'Asia/Kolkata',
      isActive: true,
      createdAt: new Date('2026-12-22T02:00:00Z'),
      updatedAt: new Date('2026-12-22T02:00:00Z'),
    };

    const first = await service.generateOccurrences(template, {
      daysAhead: 5,
      createOccurrence: async (occ) => {
        if (occ.localDate === '2026-12-23') {
          throw Object.assign(new Error('dup'), { code: 11000 });
        }
        if (occ.localDate === '2026-12-24') {
          throw new AppError('CONFLICT', 'overlap');
        }
        createdKeys.add(occ.occurrenceKey);
        await Promise.resolve();
      },
    });
    expect(first.created).toEqual(['2026-12-22']);
    expect(first.skipped).toEqual(['2026-12-23', '2026-12-24']);
    expect(first.failed).toEqual([]);

    // Second run with the same window creates nothing new (full idempotency).
    const second = await service.generateOccurrences(template, {
      daysAhead: 5,
      createOccurrence: () => Promise.reject(new Error('should not be called for existing')),
    });
    expect(second.created).toEqual([]);
    expect(second.skipped).toContain('2026-12-22');
  });

  it('rejects creating a Bike recurring template with more than 1 seat', async () => {
    const { service, getForRide } = makeDeps();
    getForRide.mockResolvedValue({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'BIKE',
      status: 'approved',
      passengerSeatCapacity: 1,
      typeIsActive: true,
    });
    const body = createRecurringRideBodySchema.parse({
      vehicle_id: VEHICLE_ID,
      origin: { address: 'Station', location: [72.84, 21.2] },
      destination: { address: 'Airport', location: [72.74, 21.11] },
      days_of_week: [1, 2],
      local_time: '09:00',
      start_date: '2026-12-23',
      end_date: '2026-12-30',
      total_passenger_seats: 2,
      price_per_seat_full_route_paise: 5_000,
      booking_mode: 'instant',
    });
    await expect(service.createTemplate(DRIVER_ID, body)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      statusCode: 422,
    });
  });
});
