import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { BookingStatus, RideStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { BookingModel, type BookingDocument } from '@/modules/bookings/index.js';
import { RideModel } from '@/modules/rides/index.js';
import type { LocationHotStore } from './location-ingestion.service.js';

export const TRACKABLE_BOOKING_STATUSES: readonly BookingStatus[] = ['confirmed', 'picked_up'];
export const TRACKABLE_RIDE_STATUSES: readonly RideStatus[] = ['scheduled', 'full', 'started'];

export type RoomAuthResult =
  | { allowed: true; rideId: string }
  | { allowed: false; reason: 'invalid_ride_id' | 'not_authorized' };

export interface BookingTrackingView {
  bookingId: string;
  rideId: string;
  bookingStatus: BookingStatus;
  location: {
    lat: number;
    lng: number;
    speed: number;
    bearing: number;
    ts: number;
    receivedAt: string;
    ageMs: number;
  } | null;
}

export interface TrackingAuthStore {
  findRideDriverAndStatus(rideId: string): Promise<{ driverId: string; status: RideStatus } | null>;
  hasTrackablePassengerBooking(rideId: string, passengerId: string): Promise<boolean>;
  findOwnedBooking(
    passengerId: string,
    bookingId: string,
  ): Promise<Pick<BookingDocument, '_id' | 'rideId' | 'passengerId' | 'status'> | null>;
}

const defaultStore: TrackingAuthStore = {
  async findRideDriverAndStatus(rideId) {
    const ride = await RideModel.findById(rideId)
      .select({ driverId: 1, status: 1 })
      .lean<{ driverId: Types.ObjectId; status: RideStatus }>()
      .exec();
    if (!ride) return null;
    return { driverId: ride.driverId.toHexString(), status: ride.status };
  },
  async hasTrackablePassengerBooking(rideId, passengerId) {
    const found = await BookingModel.exists({
      rideId: new Types.ObjectId(rideId),
      passengerId: new Types.ObjectId(passengerId),
      status: { $in: [...TRACKABLE_BOOKING_STATUSES] },
    }).exec();
    return found !== null;
  },
  async findOwnedBooking(passengerId, bookingId) {
    return BookingModel.findOne({
      _id: new Types.ObjectId(bookingId),
      passengerId: new Types.ObjectId(passengerId),
    })
      .select({ rideId: 1, passengerId: 1, status: 1 })
      .lean<Pick<BookingDocument, '_id' | 'rideId' | 'passengerId' | 'status'>>()
      .exec();
  },
};

export interface TrackingAuthDependencies {
  hotStore: Pick<LocationHotStore, 'getLatest'>;
  store?: TrackingAuthStore;
  clock?: Clock;
}

export interface TrackingAuthService {
  authorizeRideRoomJoin(input: {
    userId: string;
    role: string;
    rideId: string;
  }): Promise<RoomAuthResult>;
  getBookingTracking(input: {
    passengerId: string;
    bookingId: string;
  }): Promise<BookingTrackingView>;
}

/**
 * Authorizes both Socket.IO `ride:{id}` room joins and HTTP `GET /bookings/:id/tracking`.
 * Only the ride's owning driver or a passenger holding a `confirmed` / `picked_up` booking on
 * that ride may receive live location updates. Uniform denials prevent ride ID enumeration.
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
