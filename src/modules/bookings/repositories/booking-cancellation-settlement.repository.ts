import { Types } from 'mongoose';
import { insertOutboxEventIdempotent, runInTransaction } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { DriverProfileModel } from '@/modules/driver/driver.model.js';
import { OutboxEventModel } from '@/modules/payments/index.js';
import { RideModel, type RideDocument } from '@/modules/rides/index.js';
import type { BookingStatus } from '@/types/enums.js';
import type {
  DriverCancellationRepository,
  PassengerCancellationRepository,
  SettlementRepository,
} from '../interfaces/bookings.interface.js';
import { BookingModel, type BookingDocument } from '../models/booking.model.js';

/** Booking statuses allowing passenger-initiated cancellation. */
export const PASSENGER_CANCELLABLE_STATUSES: readonly BookingStatus[] = [
  'pending',
  'awaiting_driver',
  'confirmed',
];

/** Booking statuses allowing driver-initiated cancellation. */
export const DRIVER_CANCELLABLE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'awaiting_driver',
  'confirmed',
  'picked_up',
];

/** Creates the Mongoose-backed repository for passenger booking cancellations. */
export function createPassengerCancellationRepository(): PassengerCancellationRepository {
  return {
    runInTransaction,

    async findBookingById(bookingId, session) {
      return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
    },

    async findRideById(rideId, session) {
      return RideModel.findById(rideId).session(session).lean<RideDocument>().exec();
    },

    async cancelIfCancellable({
      bookingId,
      passengerId,
      reason,
      cancellationFeePaise,
      refundPaise,
      paymentStatus,
      session,
    }) {
      const setFields: Record<string, unknown> = {
        status: 'cancelled_by_passenger',
        cancelledBy: 'passenger',
        cancellationFeePaise,
        refundPaise,
        paymentStatus,
      };
      if (reason) setFields['cancelReason'] = reason;
      return BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          passengerId: new Types.ObjectId(passengerId),
          status: { $in: [...PASSENGER_CANCELLABLE_STATUSES] },
        },
        { $set: setFields },
        { session, returnDocument: 'after' },
      )
        .lean<BookingDocument>()
        .exec();
    },

    async insertOutboxEventIdempotent(input, session) {
      await insertOutboxEventIdempotent(OutboxEventModel, input, session);
    },
  };
}

/** Creates the Mongoose-backed repository for driver booking/ride cancellations and strike accounting. */
export function createDriverCancellationRepository(): DriverCancellationRepository {
  return {
    runInTransaction,

    async findBookingById(bookingId, session) {
      return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
    },

    async findActiveBookingsByRide(rideId, driverId, limit, session) {
      return BookingModel.find({
        rideId: new Types.ObjectId(rideId),
        driverId: new Types.ObjectId(driverId),
        status: { $in: [...DRIVER_CANCELLABLE_BOOKING_STATUSES] },
      })
        .sort({ _id: 1 })
        .limit(limit)
        .session(session)
        .lean<BookingDocument[]>()
        .exec();
    },

    async cancelIfDriverCancellable({ bookingId, driverId, reason, refundPaise, session }) {
      return BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          driverId: new Types.ObjectId(driverId),
          status: { $in: [...DRIVER_CANCELLABLE_BOOKING_STATUSES] },
        },
        {
          $set: {
            status: 'cancelled_by_driver',
            cancelledBy: 'driver',
            cancelReason: reason,
            cancellationFeePaise: 0,
            refundPaise,
            paymentStatus: 'not_due',
          },
        },
        { session, returnDocument: 'after' },
      )
        .lean<BookingDocument>()
        .exec();
    },

    async incrementDriverStrike(driverId, session) {
      const updated = await DriverProfileModel.findOneAndUpdate(
        { userId: new Types.ObjectId(driverId) },
        { $inc: { cancellationStrikeCount: 1 } },
        { session, returnDocument: 'after' },
      )
        .lean<{ cancellationStrikeCount: number }>()
        .exec();
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          'Driver profile not found while recording cancellation strike',
        );
      }
      return updated.cancellationStrikeCount;
    },

    async getDriverStrikeCount(driverId, session) {
      const profile = await DriverProfileModel.findOne({ userId: new Types.ObjectId(driverId) })
        .select({ cancellationStrikeCount: 1 })
        .session(session)
        .lean<{ cancellationStrikeCount: number }>()
        .exec();
      return profile ? profile.cancellationStrikeCount : null;
    },

    async insertOutboxEventIdempotent(input, session) {
      await insertOutboxEventIdempotent(OutboxEventModel, input, session);
    },
  };
}

/** Creates the Mongoose-backed repository for transactional post-ride booking settlement. */
export function createSettlementRepository(): SettlementRepository {
  return {
    runInTransaction,

    async findBookingById(bookingId, session) {
      return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
    },

    async markBookingPaidIfHeld(bookingId, session) {
      return BookingModel.findOneAndUpdate(
        { _id: new Types.ObjectId(bookingId), status: 'completed', paymentStatus: 'held' },
        { $set: { paymentStatus: 'paid' } },
        { session, returnDocument: 'after' },
      )
        .lean<BookingDocument>()
        .exec();
    },

    async markBookingExceptionIfHeld(bookingId, aboveHoldPaise, session) {
      return BookingModel.findOneAndUpdate(
        { _id: new Types.ObjectId(bookingId), status: 'completed', paymentStatus: 'held' },
        { $set: { paymentStatus: 'settlement_exception', aboveHoldPaise } },
        { session, returnDocument: 'after' },
      )
        .lean<BookingDocument>()
        .exec();
    },

    async incrementDriverRideStats(driverId, earningPaise, session) {
      await DriverProfileModel.updateOne(
        { userId: new Types.ObjectId(driverId) },
        { $inc: { totalRides: 1, totalEarningsPaise: earningPaise } },
        { session },
      ).exec();
    },

    async insertOutboxEventIdempotent(input, session) {
      await insertOutboxEventIdempotent(OutboxEventModel, input, session);
    },
  };
}
