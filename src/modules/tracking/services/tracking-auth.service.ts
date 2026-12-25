import { Types } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import type { BookingStatus, RideStatus } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import type {
  TrackingAuthDependencies,
  TrackingAuthService,
} from '../interfaces/tracking.interface.js';
import { createTrackingAuthRepository } from '../repositories/tracking.repository.js';

/** Booking statuses permitted to view live ride tracking. */
export const TRACKABLE_BOOKING_STATUSES: readonly BookingStatus[] = ['confirmed', 'picked_up'];
/** Ride statuses permitted to join Socket.IO live tracking rooms. */
export const TRACKABLE_RIDE_STATUSES: readonly RideStatus[] = ['scheduled', 'full', 'started'];

const defaultStore = createTrackingAuthRepository(TRACKABLE_BOOKING_STATUSES);

/**
 * Authorizes Socket.IO `ride:{id}` room joins and HTTP `GET /bookings/:id/tracking` queries,
 * returning uniform denials so unauthorized callers cannot enumerate ride or booking IDs.
 */
export function createTrackingAuthService(deps: TrackingAuthDependencies): TrackingAuthService {
  const { hotStore } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async authorizeRideRoomJoin({ userId, role, rideId }) {
      if (!Types.ObjectId.isValid(rideId)) {
        return { allowed: false, reason: 'invalid_ride_id' };
      }

      if (role === 'driver') {
        const ride = await store.findRideDriverAndStatus(rideId);
        if (!ride || ride.driverId !== userId || !TRACKABLE_RIDE_STATUSES.includes(ride.status)) {
          return { allowed: false, reason: 'not_authorized' };
        }
        return { allowed: true, rideId };
      }

      if (role === 'passenger') {
        const ride = await store.findRideDriverAndStatus(rideId);
        if (!ride || !TRACKABLE_RIDE_STATUSES.includes(ride.status)) {
          return { allowed: false, reason: 'not_authorized' };
        }
        const ok = await store.hasTrackablePassengerBooking(rideId, userId);
        if (!ok) {
          return { allowed: false, reason: 'not_authorized' };
        }
        return { allowed: true, rideId };
      }

      return { allowed: false, reason: 'not_authorized' };
    },

    async getBookingTracking({ passengerId, bookingId }) {
      if (!Types.ObjectId.isValid(passengerId) || !Types.ObjectId.isValid(bookingId)) {
        throw new AppError('VALIDATION_ERROR', 'Invalid booking identifier');
      }

      const booking = await store.findOwnedBooking(passengerId, bookingId);
      if (!booking) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      if (!TRACKABLE_BOOKING_STATUSES.includes(booking.status)) {
        throw new AppError(
          'CONFLICT',
          `Live tracking is not available for booking in status "${booking.status}"`,
        );
      }

      const rideId = booking.rideId.toHexString();
      const latest = await hotStore.getLatest(rideId);
      const nowMs = clock.now().getTime();

      return {
        bookingId,
        rideId,
        bookingStatus: booking.status,
        location: latest
          ? {
              lat: latest.lat,
              lng: latest.lng,
              speed: latest.speed,
              bearing: latest.bearing,
              ts: latest.ts,
              receivedAt: latest.receivedAt,
              ageMs: Math.max(0, nowMs - latest.ts),
            }
          : null,
      };
    },
  };
}
