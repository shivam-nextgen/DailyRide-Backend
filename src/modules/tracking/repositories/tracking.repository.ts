import { Types } from 'mongoose';
import { BookingModel, type BookingDocument } from '@/modules/bookings/index.js';
import { RideModel } from '@/modules/rides/index.js';
import type { RideStatus } from '@/types/enums.js';
import type {
  RideOwnershipInfo,
  TrackingAuthStore,
  TrackingPersistenceStore,
} from '../interfaces/tracking.interface.js';
import {
  RideTrackingPointModel,
  type RideTrackingPointDocument,
} from '../models/tracking-point.model.js';

/** Reads minimal `(driverId, status)` ride ownership metadata for GPS ingestion checks. */
export async function lookupRideOwnership(rideId: string): Promise<RideOwnershipInfo | null> {
  const doc = await RideModel.findById(rideId)
    .select({ driverId: 1, status: 1 })
    .lean<{ driverId: Types.ObjectId; status: string }>()
    .exec();
  if (!doc) return null;
  return { driverId: doc.driverId.toHexString(), status: doc.status };
}

/** Creates the Mongoose-backed repository for ride tracking room and passenger authorization. */
export function createTrackingAuthRepository(
  trackableBookingStatuses: readonly BookingDocument['status'][],
): TrackingAuthStore {
  return {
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
        status: { $in: [...trackableBookingStatuses] },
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
}

/** Creates the Mongoose-backed repository for sampled GPS trail points (`rideTrackingPoints`). */
export function createTrackingPersistenceRepository(): TrackingPersistenceStore {
  return {
    async insertPoint(point) {
      await RideTrackingPointModel.create(point);
    },

    async listRecentByRide(rideId, limit) {
      return RideTrackingPointModel.find({ rideId: new Types.ObjectId(rideId) })
        .sort({ recordedAt: -1 })
        .limit(limit)
        .lean<RideTrackingPointDocument[]>()
        .exec();
    },
  };
}
