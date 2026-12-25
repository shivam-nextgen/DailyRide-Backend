import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import {
  addCalendarDays,
  generateRecurringOccurrences,
  toLocalDateString,
} from '../helpers/recurrence.helper.js';
import {
  assertApprovedDriverVehicleAndSeats,
  assertCityVehicleDetourAndFareBand,
  computeValidatedTripRoute,
  toRecurringRideDto,
} from '../helpers/ride-publish-guard.helper.js';
import type {
  GenerateSummary,
  RecurringRideDependencies,
  RecurringRideService,
} from '../interfaces/rides.interface.js';
import { createRecurringRideRepository } from '../repositories/recurring-ride.repository.js';

/**
 * Creates the recurring commute template service for template creation and idempotent daily
 * occurrence generation.
 */
export function createRecurringRideService(deps: RecurringRideDependencies): RecurringRideService {
  const { driver, vehicles, maps, eligibility, getCityConfig } = deps;
  const repository = deps.repository ?? deps.store ?? createRecurringRideRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async createTemplate(userId, input) {
      const vehicle = await assertApprovedDriverVehicleAndSeats({
        driver,
        vehicles,
        userId,
        vehicleId: input.vehicle_id,
        seats: input.total_passenger_seats,
        kycMessage: 'Your driver KYC must be approved before creating a recurring ride.',
        vehicleMessage: 'This vehicle must be approved before you can create a recurring ride.',
      });

      // Guard against scheduling an entire template in the past (evaluated in the template timezone).
      const todayLocal = toLocalDateString(clock.now(), input.timezone);
      if (input.end_date < todayLocal) {
        throw new AppError('VALIDATION_ERROR', 'end_date cannot be in the past.', {
          errors: [{ path: 'end_date', message: 'Schedule already ended' }],
        });
      }

      const { computed, area } = await computeValidatedTripRoute({
        maps,
        eligibility,
        origin: input.origin.location,
        destination: input.destination.location,
        waypoints: input.waypoints.map((wp) => wp.location),
        tooCloseMessage: 'Origin and destination are too close for a recurring ride.',
      });

      const cityConfig = await getCityConfig(area.cityId);
      assertCityVehicleDetourAndFareBand({
        cityConfig,
        vehicleTypeCode: vehicle.vehicleTypeCode,
        distanceMeters: computed.distanceMeters,
        detourLimitMeters: input.driver_detour_limit_meters,
        pricePaise: input.price_per_seat_full_route_paise,
        requireVehicleEnabled: true,
      });

      const created = await repository.create({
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
      return toRecurringRideDto(created);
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
        if (
          repository.existsOccurrence &&
          (await repository.existsOccurrence(occurrence.occurrenceKey))
        ) {
          summary.skipped.push(occurrence.localDate);
          continue;
        }
        try {
          await createOccurrence(occurrence);
          summary.created.push(occurrence.localDate);
        } catch (error) {
          const isOverlap = error instanceof AppError && error.code === 'CONFLICT';
          if (isDuplicateKeyError(error) || isOverlap) {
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
