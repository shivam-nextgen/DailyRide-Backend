import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { AppError } from '@/errors/app-error.js';
import { addSeconds, systemClock } from '@/utils/date.js';
import { buildPageMeta } from '@/utils/pagination.js';
import {
  assertApprovedDriverVehicleAndSeats,
  assertCityVehicleDetourAndFareBand,
  computeValidatedTripRoute,
  toRideDto,
} from '../helpers/ride-publish-guard.helper.js';
import { allowedRidePredecessors, EDITABLE_RIDE_STATUSES } from '../helpers/ride-status.helper.js';
import type { RideService, RideServiceDependencies } from '../interfaces/rides.interface.js';
import { createRideRepository } from '../repositories/ride.repository.js';

/** Drivers can start a scheduled ride up to this many minutes before departure. */
export const MAX_EARLY_START_MINUTES = 60;

const rideNotFound = (): AppError => new AppError('RIDE_NOT_FOUND', 'Ride not found.');

/**
 * Driver ride creation, lifecycle state machine, and listing. Enforces approved KYC, approved
 * vehicle, master + city vehicle switches, verified RC seat capacity, active service-area
 * eligibility, server-side canonical route generation, city fare-band & detour bounds, immutable
 * pricing snapshot, and overlap conflict checks.
 */
export function createRideService(deps: RideServiceDependencies): RideService {
  const {
    driver,
    vehicles,
    maps,
    eligibility,
    getCityConfig,
    initializeRideSegments,
    cancelRideBookings,
  } = deps;
  const repository = deps.repository ?? deps.store ?? createRideRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async create(userId, input) {
      const vehicle = await assertApprovedDriverVehicleAndSeats({
        driver,
        vehicles,
        userId,
        vehicleId: input.vehicle_id,
        seats: input.total_passenger_seats,
        kycMessage: 'Your driver KYC must be approved before publishing a ride.',
        vehicleMessage: 'This vehicle must be approved before you can publish a ride.',
      });

      const { computed, geometry, area } = await computeValidatedTripRoute({
        maps,
        eligibility,
        origin: input.origin.location,
        destination: input.destination.location,
        waypoints: input.waypoints.map((wp) => wp.location),
        tooCloseMessage: 'Origin and destination are too close to publish a ride.',
        includeTooCloseErrorPath: true,
      });

      const cityConfig = await getCityConfig(area.cityId);
      assertCityVehicleDetourAndFareBand({
        cityConfig,
        vehicleTypeCode: vehicle.vehicleTypeCode,
        distanceMeters: computed.distanceMeters,
        detourLimitMeters: input.driver_detour_limit_meters,
        pickupRadiusMeters: input.pickup_radius_meters,
        dropRadiusMeters: input.drop_radius_meters,
        pricePaise: input.price_per_seat_full_route_paise,
        requireVehicleEnabled: true,
      });

      const expectedEndAt = addSeconds(input.departure_at, computed.durationSeconds);

      // Fast pre-check before entering the write transaction; `repository.create` re-checks transactionally.
      if (
        await repository.hasOverlappingRide({
          driverId: userId,
          startsAt: input.departure_at,
          endsAt: expectedEndAt,
        })
      ) {
        throw new AppError(
          'CONFLICT',
          'You already have another active ride overlapping this time window.',
        );
      }

      // Guard against departure time slipping into the past during slow upstream Maps calls.
      if (input.departure_at.getTime() <= clock.now().getTime()) {
        throw new AppError('VALIDATION_ERROR', 'Departure time must be in the future.', {
          errors: [{ path: 'departure_at', message: 'Departure time is in the past' }],
        });
      }

      const created = await repository.create({
        driverId: new Types.ObjectId(userId),
        vehicleId: new Types.ObjectId(vehicle.id),
        cityId: new Types.ObjectId(area.cityId),
        cityCode: area.cityCode,
        stateCode: area.stateCode,
        countryCode: area.countryCode,
        serviceAreaId: new Types.ObjectId(area.serviceAreaId),
        serviceAreaVersion: area.serviceAreaVersion,
        vehicleTypeCode: vehicle.vehicleTypeCode,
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
        route: {
          encodedPolyline: computed.encodedPolyline,
          geometry,
          distanceMeters: computed.distanceMeters,
          durationSeconds: computed.durationSeconds,
          routeProvider: computed.provider,
          routeVersion: 1,
        },
        departureAt: input.departure_at,
        expectedEndAt,
        totalPassengerSeats: input.total_passenger_seats,
        pricePerSeatFullRoutePaise: input.price_per_seat_full_route_paise,
        pricingSnapshot: {
          cityConfigId: new Types.ObjectId(cityConfig.id),
          cityConfigVersion: cityConfig.version,
          currency: cityConfig.currency,
          timezone: cityConfig.timezone,
          minFarePaise: cityConfig.minFarePaise,
          commissionBasisPoints: cityConfig.commissionBasisPoints,
        },
        bookingMode: input.booking_mode,
        womenOnly: input.women_only,
        driverDetourLimitMeters: input.driver_detour_limit_meters,
        pickupRadiusMeters:
          input.pickup_radius_meters ??
          Math.min(1_000, cityConfig.effectiveMaxPickupRadiusMeters ?? 1_000),
        dropRadiusMeters:
          input.drop_radius_meters ??
          Math.min(1_000, cityConfig.effectiveMaxDropRadiusMeters ?? 1_000),
        rules: input.rules,
        status: 'scheduled',
      });

      if (initializeRideSegments) {
        await initializeRideSegments({
          rideId: created._id.toHexString(),
          distanceMeters: computed.distanceMeters,
          capacity: input.total_passenger_seats,
        });
      }

      getLogger().info(
        {
          userId,
          rideId: created._id.toHexString(),
          cityCode: area.cityCode,
          vehicleTypeCode: vehicle.vehicleTypeCode,
          distanceMeters: computed.distanceMeters,
        },
        'Ride published',
      );
      return toRideDto(created);
    },

    async listMine(userId, { status, page }) {
      await driver.getVerificationStatus(userId);
      const { docs, total } = await repository.listByDriver({ driverId: userId, status, page });
      return { items: docs.map(toRideDto), pagination: buildPageMeta(page, total) };
    },

    async getMine(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const doc = await repository.findOwnedById(userId, rideId);
      if (!doc) throw rideNotFound();
      return toRideDto(doc);
    },

    async update(userId, rideId, patch) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      if (!EDITABLE_RIDE_STATUSES.includes(existing.status)) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be edited.`,
        );
      }

      if (
        patch.driver_detour_limit_meters !== undefined ||
        patch.pickup_radius_meters !== undefined ||
        patch.drop_radius_meters !== undefined ||
        patch.price_per_seat_full_route_paise !== undefined
      ) {
        const cityConfig = await getCityConfig(existing.cityId.toHexString());
        assertCityVehicleDetourAndFareBand({
          cityConfig,
          vehicleTypeCode: existing.vehicleTypeCode,
          distanceMeters: existing.route.distanceMeters,
          detourLimitMeters: patch.driver_detour_limit_meters,
          pickupRadiusMeters: patch.pickup_radius_meters,
          dropRadiusMeters: patch.drop_radius_meters,
          pricePaise: patch.price_per_seat_full_route_paise,
          requireVehicleEnabled: false,
        });
      }

      const set: Record<string, unknown> = {};
      if (patch.departure_at !== undefined) {
        const expectedEndAt = addSeconds(patch.departure_at, existing.route.durationSeconds);
        const overlapping = await repository.hasOverlappingRide({
          driverId: userId,
          startsAt: patch.departure_at,
          endsAt: expectedEndAt,
          excludeRideId: rideId,
        });
        if (overlapping) {
          throw new AppError(
            'CONFLICT',
            'You already have another active ride overlapping this time window.',
          );
        }
        set['departureAt'] = patch.departure_at;
        set['expectedEndAt'] = expectedEndAt;
      }
      if (patch.price_per_seat_full_route_paise !== undefined) {
        set['pricePerSeatFullRoutePaise'] = patch.price_per_seat_full_route_paise;
      }
      if (patch.booking_mode !== undefined) set['bookingMode'] = patch.booking_mode;
      if (patch.women_only !== undefined) set['womenOnly'] = patch.women_only;
      if (patch.driver_detour_limit_meters !== undefined) {
        set['driverDetourLimitMeters'] = patch.driver_detour_limit_meters;
      }
      if (patch.pickup_radius_meters !== undefined) {
        set['pickupRadiusMeters'] = patch.pickup_radius_meters;
      }
      if (patch.drop_radius_meters !== undefined) {
        set['dropRadiusMeters'] = patch.drop_radius_meters;
      }
      if (patch.rules !== undefined) set['rules'] = patch.rules;

      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: EDITABLE_RIDE_STATUSES,
        set,
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be updated.');
      }
      return toRideDto(updated);
    },

    async pause(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('paused'),
        set: { status: 'paused' },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be paused.`,
        );
      }
      return toRideDto(updated);
    },

    async resume(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      if (existing.status !== 'paused') {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be resumed.`,
        );
      }
      if (existing.departureAt.getTime() <= clock.now().getTime()) {
        throw new AppError('CONFLICT', 'This ride departure time has already passed.');
      }
      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: ['paused'],
        set: { status: 'scheduled' },
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be resumed.');
      }
      return toRideDto(updated);
    },

    async cancel(userId, rideId, reason) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('cancelled'),
        set: {
          status: 'cancelled',
          cancelledBy: 'driver',
          cancelReason: reason,
          endedAt: clock.now(),
        },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be cancelled.`,
        );
      }
      if (cancelRideBookings) {
        await cancelRideBookings({ driverId: userId, rideId, reason });
      }
      getLogger().info({ userId, rideId, previousStatus: existing.status }, 'Ride cancelled');
      return toRideDto(updated);
    },

    async start(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const allowed = allowedRidePredecessors('started');
      if (!allowed.includes(existing.status)) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be started.`,
        );
      }
      const now = clock.now();
      const earliestStartMs = existing.departureAt.getTime() - MAX_EARLY_START_MINUTES * 60_000;
      if (now.getTime() < earliestStartMs) {
        throw new AppError(
          'CONFLICT',
          `A ride can only be started up to ${String(MAX_EARLY_START_MINUTES)} minutes before departure.`,
        );
      }
      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowed,
        set: { status: 'started', startedAt: now },
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be started.');
      }
      getLogger().info({ userId, rideId }, 'Ride started');
      return toRideDto(updated);
    },

    async complete(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await repository.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await repository.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('completed'),
        set: { status: 'completed', endedAt: clock.now() },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be completed.`,
        );
      }
      getLogger().info({ userId, rideId }, 'Ride completed');
      return toRideDto(updated);
    },
  };
}
