import { AppError } from '@/errors/app-error.js';
import type { CityConfigDto } from '@/modules/city-config/city-config.service.js';
import type { DriverService } from '@/modules/driver/driver.service.js';
import type {
  ServiceAreaEligibilityService,
  TripEligibilityResult,
} from '@/modules/service-areas/eligibility.service.js';
import { BIKE_PASSENGER_SEATS } from '@/modules/vehicles/vehicle-rules.js';
import type { VehicleService } from '@/modules/vehicles/vehicle.service.js';
import type { ComputedRoute, MapsProvider } from '@/services/maps/maps-provider.js';
import type { VehicleTypeCode } from '@/types/enums.js';
import { decodePolyline, pointsToLineString, type LngLat } from '@/utils/route-geometry.js';
import type { RecurringRideDto, RideDto } from '../interfaces/rides.interface.js';
import type { RecurringRideDocument } from '../models/recurring-ride.model.js';
import type { RideDocument } from '../models/ride.model.js';
import { validateDriverDetourLimit } from './detour-policy.helper.js';

/** Minimum road distance for a publishable ride (rejects origin == destination trips). */
export const MIN_RIDE_DISTANCE_METERS = 500;

/** Serializes a persisted `RideDocument` into a public `RideDto`. */
export function toRideDto(doc: RideDocument): RideDto {
  return {
    id: doc._id.toHexString(),
    driverId: doc.driverId.toHexString(),
    vehicleId: doc.vehicleId.toHexString(),
    cityId: doc.cityId.toHexString(),
    cityCode: doc.cityCode,
    stateCode: doc.stateCode,
    countryCode: doc.countryCode,
    serviceAreaId: doc.serviceAreaId.toHexString(),
    serviceAreaVersion: doc.serviceAreaVersion,
    vehicleTypeCode: doc.vehicleTypeCode,
    origin: { address: doc.origin.address, location: doc.origin.location.coordinates },
    destination: {
      address: doc.destination.address,
      location: doc.destination.location.coordinates,
    },
    waypoints: doc.waypoints.map((wp) => ({
      sequence: wp.sequence,
      address: wp.address,
      location: wp.location.coordinates,
    })),
    route: {
      encodedPolyline: doc.route.encodedPolyline,
      geometry: doc.route.geometry,
      distanceMeters: doc.route.distanceMeters,
      durationSeconds: doc.route.durationSeconds,
      routeProvider: doc.route.routeProvider,
      routeVersion: doc.route.routeVersion,
    },
    departureAt: doc.departureAt.toISOString(),
    expectedEndAt: doc.expectedEndAt.toISOString(),
    totalPassengerSeats: doc.totalPassengerSeats,
    pricePerSeatFullRoutePaise: doc.pricePerSeatFullRoutePaise,
    pricingSnapshot: {
      cityConfigId: doc.pricingSnapshot.cityConfigId.toHexString(),
      cityConfigVersion: doc.pricingSnapshot.cityConfigVersion,
      currency: doc.pricingSnapshot.currency,
      timezone: doc.pricingSnapshot.timezone,
      minFarePaise: doc.pricingSnapshot.minFarePaise,
      commissionBasisPoints: doc.pricingSnapshot.commissionBasisPoints,
    },
    bookingMode: doc.bookingMode,
    womenOnly: doc.womenOnly,
    driverDetourLimitMeters: doc.driverDetourLimitMeters,
    pickupRadiusMeters: doc.pickupRadiusMeters ?? 1_000,
    dropRadiusMeters: doc.dropRadiusMeters ?? 1_000,
    rules: [...doc.rules],
    status: doc.status,
    startedAt: doc.startedAt ? doc.startedAt.toISOString() : null,
    endedAt: doc.endedAt ? doc.endedAt.toISOString() : null,
    cancelledBy: doc.cancelledBy ?? null,
    cancelReason: doc.cancelReason ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

/** Serializes a persisted `RecurringRideDocument` into a public `RecurringRideDto`. */
export function toRecurringRideDto(doc: RecurringRideDocument): RecurringRideDto {
  return {
    id: doc._id.toHexString(),
    driverId: doc.driverId.toHexString(),
    vehicleId: doc.vehicleId.toHexString(),
    cityId: doc.cityId.toHexString(),
    vehicleTypeCode: doc.vehicleTypeCode,
    daysOfWeek: [...doc.daysOfWeek],
    localTime: doc.localTime,
    startDate: doc.startDate,
    endDate: doc.endDate,
    timezone: doc.timezone,
    bookingMode: doc.template.bookingMode,
    totalPassengerSeats: doc.template.totalPassengerSeats,
    pricePerSeatFullRoutePaise: doc.template.pricePerSeatFullRoutePaise,
    driverDetourLimitMeters: doc.template.driverDetourLimitMeters,
    isActive: doc.isActive,
    createdAt: doc.createdAt.toISOString(),
  };
}

/**
 * Verifies approved driver KYC, vehicle ownership & approval, master vehicle-type switch,
 * and RC/Bike passenger seat limits before publishing a ride or recurring commute template.
 */
export async function assertApprovedDriverVehicleAndSeats(input: {
  driver: DriverService;
  vehicles: VehicleService;
  userId: string;
  vehicleId: string;
  seats: number;
  kycMessage: string;
  vehicleMessage: string;
}): Promise<Awaited<ReturnType<VehicleService['getForRide']>>> {
  const { kycStatus } = await input.driver.getVerificationStatus(input.userId);
  if (kycStatus !== 'approved') {
    throw new AppError('KYC_NOT_APPROVED', input.kycMessage);
  }

  const vehicle = await input.vehicles.getForRide(input.userId, input.vehicleId);
  if (vehicle.status !== 'approved' || vehicle.passengerSeatCapacity === null) {
    throw new AppError('FORBIDDEN', input.vehicleMessage);
  }
  if (!vehicle.typeIsActive) {
    throw new AppError(
      'FORBIDDEN',
      `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled for rides yet.`,
    );
  }

  if (vehicle.vehicleTypeCode === 'BIKE' && input.seats !== BIKE_PASSENGER_SEATS) {
    throw new AppError('VALIDATION_ERROR', 'A bike ride carries exactly one passenger.', {
      errors: [{ path: 'total_passenger_seats', message: 'A bike carries exactly one passenger' }],
    });
  }
  const maxAllowedSeats =
    vehicle.vehicleTypeCode === 'BIKE' ? BIKE_PASSENGER_SEATS : vehicle.passengerSeatCapacity;
  if (input.seats > maxAllowedSeats) {
    throw new AppError(
      'VALIDATION_ERROR',
      `This vehicle can carry at most ${String(maxAllowedSeats)} passenger seats.`,
      {
        errors: [
          {
            path: 'total_passenger_seats',
            message: `Maximum allowed passenger seats is ${String(maxAllowedSeats)}`,
          },
        ],
      },
    );
  }
  return vehicle;
}

/**
 * Computes canonical route geometry server-side via MapsProvider, rejects degenerate short trips,
 * and validates service-area city/corridor eligibility across origin, destination, and polyline.
 */
export async function computeValidatedTripRoute(input: {
  maps: MapsProvider;
  eligibility: ServiceAreaEligibilityService;
  origin: LngLat;
  destination: LngLat;
  waypoints: readonly LngLat[];
  tooCloseMessage: string;
  includeTooCloseErrorPath?: boolean;
}): Promise<{
  computed: ComputedRoute;
  geometry: ReturnType<typeof pointsToLineString>;
  area: TripEligibilityResult;
}> {
  const computed = await input.maps.computeRoute({
    origin: [input.origin[0], input.origin[1]],
    destination: [input.destination[0], input.destination[1]],
    ...(input.waypoints.length > 0
      ? { waypoints: input.waypoints.map((wp) => [wp[0], wp[1]] as [number, number]) }
      : {}),
  });
  if (computed.distanceMeters < MIN_RIDE_DISTANCE_METERS) {
    throw new AppError(
      'VALIDATION_ERROR',
      input.tooCloseMessage,
      input.includeTooCloseErrorPath
        ? {
            errors: [
              {
                path: 'destination',
                message: `Route distance must be at least ${String(MIN_RIDE_DISTANCE_METERS)} meters`,
              },
            ],
          }
        : undefined,
    );
  }

  const routePoints = decodePolyline(computed.encodedPolyline);
  const geometry = pointsToLineString(routePoints);
  const area = await input.eligibility.validateTrip({
    origin: input.origin,
    destination: input.destination,
    routePoints,
  });

  return { computed, geometry, area };
}

/** Validates city vehicle enablement, detour cap, pickup/drop radii, and city fare band. */
export function assertCityVehicleDetourAndFareBand(input: {
  cityConfig: CityConfigDto;
  vehicleTypeCode: VehicleTypeCode;
  distanceMeters: number;
  detourLimitMeters?: number | undefined;
  pickupRadiusMeters?: number | undefined;
  dropRadiusMeters?: number | undefined;
  pricePaise?: number | undefined;
  requireVehicleEnabled?: boolean;
}): void {
  const {
    cityConfig,
    vehicleTypeCode,
    distanceMeters,
    detourLimitMeters,
    pickupRadiusMeters,
    dropRadiusMeters,
    pricePaise,
    requireVehicleEnabled = true,
  } = input;

  const vehicleConfig = cityConfig.vehicles[vehicleTypeCode];
  if (!vehicleConfig || (requireVehicleEnabled && !vehicleConfig.enabled)) {
    throw new AppError(
      'FORBIDDEN',
      `${vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled in this city.`,
    );
  }
  if (detourLimitMeters !== undefined) {
    validateDriverDetourLimit(detourLimitMeters, cityConfig.effectiveMaxDetourMeters);
  }

  const maxPickupRadius = cityConfig.effectiveMaxPickupRadiusMeters ?? 1_000;
  if (pickupRadiusMeters !== undefined && pickupRadiusMeters > maxPickupRadius) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Pickup radius cannot exceed the city maximum of ${String(maxPickupRadius)} meters.`,
      {
        errors: [
          {
            path: 'pickup_radius_meters',
            message: `Maximum allowed pickup radius is ${String(maxPickupRadius)} meters`,
          },
        ],
      },
    );
  }
  const maxDropRadius = cityConfig.effectiveMaxDropRadiusMeters ?? 1_000;
  if (dropRadiusMeters !== undefined && dropRadiusMeters > maxDropRadius) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Drop radius cannot exceed the city maximum of ${String(maxDropRadius)} meters.`,
      {
        errors: [
          {
            path: 'drop_radius_meters',
            message: `Maximum allowed drop radius is ${String(maxDropRadius)} meters`,
          },
        ],
      },
    );
  }

  if (pricePaise !== undefined && pricePaise < cityConfig.minFarePaise) {
    throw new AppError(
      'PRICE_OUT_OF_RANGE',
      `The price per seat must be at least ₹${(cityConfig.minFarePaise / 100).toFixed(2)}.`,
      {
        errors: [
          {
            path: 'price_per_seat_full_route_paise',
            minAllowedPaise: cityConfig.minFarePaise,
          },
        ],
      },
    );
  }
  if (
    pricePaise !== undefined &&
    vehicleConfig.minPricePerKmPaise !== null &&
    vehicleConfig.maxPricePerKmPaise !== null
  ) {
    const minAllowedPaise = Math.round((distanceMeters * vehicleConfig.minPricePerKmPaise) / 1000);
    const maxAllowedPaise = Math.round((distanceMeters * vehicleConfig.maxPricePerKmPaise) / 1000);
    if (pricePaise < minAllowedPaise || pricePaise > maxAllowedPaise) {
      throw new AppError(
        'PRICE_OUT_OF_RANGE',
        'The price per seat is outside the configured city fare band.',
        {
          errors: [
            {
              path: 'price_per_seat_full_route_paise',
              minAllowedPaise,
              maxAllowedPaise,
            },
          ],
        },
      );
    }
  }
}
