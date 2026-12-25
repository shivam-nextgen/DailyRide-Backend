import { Types } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { AppError } from '../../errors/app-error.js';
import type { MapsProvider } from '../../services/maps/maps-provider.js';
import type { BookingMode, VehicleTypeCode } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { decodePolyline, pointsToLineString } from '../../utils/route-geometry.js';
import type { CityConfigDto } from '../city-config/city-config.service.js';
import type { DriverService } from '../driver/driver.service.js';
import type { ServiceAreaEligibilityService } from '../service-areas/eligibility.service.js';
import { BIKE_PASSENGER_SEATS } from '../vehicles/vehicle-rules.js';
import type { VehicleService } from '../vehicles/vehicle.service.js';
import {
  addCalendarDays,
  generateRecurringOccurrences,
  toLocalDateString,
  type RecurringOccurrence,
} from './recurrence.js';
import {
  RecurringRideModel,
  type RecurringRide,
  type RecurringRideDocument,
} from './recurring-ride.model.js';
import type { CreateRecurringRideBody } from './recurring-ride.validation.js';
import { MIN_RIDE_DISTANCE_METERS } from './ride.service.js';
import { RideModel } from './ride.model.js';

const DUPLICATE_KEY = 11000;

export interface RecurringRideView {
  id: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  vehicleTypeCode: VehicleTypeCode;
  daysOfWeek: number[];
  localTime: string;
  startDate: string;
  endDate: string;
  timezone: string;
  bookingMode: BookingMode;
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  driverDetourLimitMeters: number;
  isActive: boolean;
  createdAt: string;
}

export interface GenerateSummary {
  templateId: string;
  created: string[];
  skipped: string[];
  failed: { localDate: string; reason: string }[];
}

export interface RecurringRideStore {
  create(doc: RecurringRide): Promise<RecurringRideDocument>;
  existsOccurrence?(occurrenceKey: string): Promise<boolean>;
}

const defaultStore: RecurringRideStore = {
  async create(doc) {
    const created = await RecurringRideModel.create(doc);
    return created.toObject() as unknown as RecurringRideDocument;
  },
  async existsOccurrence(occurrenceKey) {
    const existing = await RideModel.exists({ recurringOccurrenceKey: occurrenceKey });
    return existing !== null;
  },
};

export interface RecurringRideDependencies {
  driver: DriverService;
  vehicles: VehicleService;
  maps: MapsProvider;
  eligibility: ServiceAreaEligibilityService;
  getCityConfig: (cityId: string) => Promise<CityConfigDto>;
  store?: RecurringRideStore;
  clock?: Clock;
}

export interface RecurringRideService {
  createTemplate(userId: string, input: CreateRecurringRideBody): Promise<RecurringRideView>;
  /**
   * Idempotently materializes upcoming ride instances for one template using a caller-supplied
   * creator (e.g. from the daily `create-recurring-rides` BullMQ job in G06). Duplicate occurrence
   * keys and overlapping rides are skipped cleanly.
   */
  generateOccurrences(
    template: RecurringRideDocument,
    options: {
      daysAhead: number;
      createOccurrence: (occurrence: RecurringOccurrence) => Promise<void>;
    },
  ): Promise<GenerateSummary>;
}

function toView(doc: RecurringRideDocument): RecurringRideView {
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

export function createRecurringRideService(deps: RecurringRideDependencies): RecurringRideService {
  const { driver, vehicles, maps, eligibility, getCityConfig } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async createTemplate(userId, input) {
      const { kycStatus } = await driver.getVerificationStatus(userId);
      if (kycStatus !== 'approved') {
        throw new AppError(
          'KYC_NOT_APPROVED',
          'Your driver KYC must be approved before creating a recurring ride.',
        );
      }

      const vehicle = await vehicles.getForRide(userId, input.vehicle_id);
      if (vehicle.status !== 'approved' || vehicle.passengerSeatCapacity === null) {
        throw new AppError(
          'FORBIDDEN',
          'This vehicle must be approved before you can create a recurring ride.',
        );
      }
      if (!vehicle.typeIsActive) {
        throw new AppError(
          'FORBIDDEN',
          `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled for rides yet.`,
        );
      }

      if (
        vehicle.vehicleTypeCode === 'BIKE' &&
        input.total_passenger_seats !== BIKE_PASSENGER_SEATS
      ) {
        throw new AppError('VALIDATION_ERROR', 'A bike ride carries exactly one passenger.', {
          errors: [
            { path: 'total_passenger_seats', message: 'A bike carries exactly one passenger' },
          ],
        });
      }
      const maxAllowedSeats =
        vehicle.vehicleTypeCode === 'BIKE' ? BIKE_PASSENGER_SEATS : vehicle.passengerSeatCapacity;
      if (input.total_passenger_seats > maxAllowedSeats) {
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

      // Guard against scheduling an entire template in the past (evaluated in the template timezone).
      const todayLocal = toLocalDateString(clock.now(), input.timezone);
      if (input.end_date < todayLocal) {
        throw new AppError('VALIDATION_ERROR', 'end_date cannot be in the past.', {
          errors: [{ path: 'end_date', message: 'Schedule already ended' }],
        });
      }

      const computed = await maps.computeRoute({
        origin: input.origin.location,
        destination: input.destination.location,
        ...(input.waypoints.length > 0
          ? { waypoints: input.waypoints.map((wp) => wp.location) }
          : {}),
      });
      if (computed.distanceMeters < MIN_RIDE_DISTANCE_METERS) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Origin and destination are too close for a recurring ride.',
        );
      }
      const routePoints = decodePolyline(computed.encodedPolyline);
      pointsToLineString(routePoints); // verify non-degenerate geometry

      const area = await eligibility.validateTrip({
        origin: input.origin.location,
        destination: input.destination.location,
        routePoints,
      });

      const cityConfig = await getCityConfig(area.cityId);
      const vehicleConfig = cityConfig.vehicles[vehicle.vehicleTypeCode];
      if (!vehicleConfig?.enabled) {
        throw new AppError(
          'FORBIDDEN',
          `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled in this city.`,
        );
      }
      if (input.driver_detour_limit_meters > cityConfig.effectiveMaxDetourMeters) {
        throw new AppError(
          'VALIDATION_ERROR',
          `Detour limit cannot exceed the city maximum of ${String(cityConfig.effectiveMaxDetourMeters)} meters.`,
        );
      }
      if (input.price_per_seat_full_route_paise < cityConfig.minFarePaise) {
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
      if (vehicleConfig.minPricePerKmPaise !== null && vehicleConfig.maxPricePerKmPaise !== null) {
        const minAllowedPaise = Math.round(
          (computed.distanceMeters * vehicleConfig.minPricePerKmPaise) / 1000,
        );
        const maxAllowedPaise = Math.round(
          (computed.distanceMeters * vehicleConfig.maxPricePerKmPaise) / 1000,
        );
        if (
          input.price_per_seat_full_route_paise < minAllowedPaise ||
          input.price_per_seat_full_route_paise > maxAllowedPaise
        ) {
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

      const created = await store.create({
        driverId: new Types.ObjectId(userId),
        vehicleId: new Types.ObjectId(vehicle.id),
        cityId: new Types.ObjectId(area.cityId),
        vehicleTypeCode: vehicle.vehicleTypeCode,
        template: {
          origin: {
            address: input.origin.address,
            location: { type: 'Point', coordinates: input.origin.location },
          },
          destination: {
            address: input.destination.address,
            location: { type: 'Point', coordinates: input.destination.location },
          },
          waypoints: input.waypoints.map((wp, index) => ({
            sequence: index + 1,
            address: wp.address,
            location: { type: 'Point', coordinates: wp.location },
          })),
          totalPassengerSeats: input.total_passenger_seats,
          pricePerSeatFullRoutePaise: input.price_per_seat_full_route_paise,
          bookingMode: input.booking_mode,
          womenOnly: input.women_only,
          driverDetourLimitMeters: input.driver_detour_limit_meters,
          rules: input.rules,
        },
        daysOfWeek: input.days_of_week,
        localTime: input.local_time,
        startDate: input.start_date,
        endDate: input.end_date,
        timezone: input.timezone,
        isActive: true,
      });

      getLogger().info(
        { userId, templateId: created._id.toHexString(), timezone: input.timezone },
        'Recurring ride template created',
      );
      return toView(created);
    },

    async generateOccurrences(template, { daysAhead, createOccurrence }) {
      const templateId = template._id.toHexString();
      const summary: GenerateSummary = { templateId, created: [], skipped: [], failed: [] };
      if (!template.isActive) return summary;

      const now = clock.now();
      const fromDate = toLocalDateString(now, template.timezone);
      const toDate = addCalendarDays(fromDate, Math.max(0, daysAhead));
      const occurrences = generateRecurringOccurrences({
        templateId,
        timezone: template.timezone,
        localTime: template.localTime,
        daysOfWeek: template.daysOfWeek,
        startDate: template.startDate,
        endDate: template.endDate,
        fromDate,
        toDate,
      });

      for (const occurrence of occurrences) {
        if (occurrence.departureAt.getTime() <= now.getTime()) {
          summary.skipped.push(occurrence.localDate);
          continue;
        }
        if (store.existsOccurrence && (await store.existsOccurrence(occurrence.occurrenceKey))) {
          summary.skipped.push(occurrence.localDate);
          continue;
        }
        try {
          await createOccurrence(occurrence);
          summary.created.push(occurrence.localDate);
        } catch (error) {
          const isDuplicate = (error as { code?: number }).code === DUPLICATE_KEY;
          const isOverlap = error instanceof AppError && error.code === 'CONFLICT';
          if (isDuplicate || isOverlap) {
            summary.skipped.push(occurrence.localDate);
            continue;
          }
          summary.failed.push({
            localDate: occurrence.localDate,
            reason: error instanceof Error ? error.message : 'Unknown error',
          });
        }
      }
      return summary;
    },
  };
}
