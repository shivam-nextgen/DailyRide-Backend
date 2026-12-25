import { Types } from 'mongoose';
import { insertOutboxEventIdempotent, runInTransaction } from '@/database/index.js';
import { OutboxEventModel } from '@/modules/payments/index.js';
import { toSkipLimit } from '@/utils/pagination.js';
import { PENDING_APPROVAL_STATUSES } from '../helpers/booking-status.helper.js';
import type {
  BookingApprovalRepository,
  BookingCompletionRepository,
  PickupVerificationRepository,
} from '../interfaces/bookings.interface.js';
import { BookingModel, type BookingDocument } from '../models/booking.model.js';

/** Creates the Mongoose-backed repository for driver booking approval, rejection, and expiry timeouts. */
export function createBookingApprovalRepository(): BookingApprovalRepository {
  return {
    runInTransaction,

    async listPendingForDriver({ driverId, now, page }) {
      const filter = {
        driverId: new Types.ObjectId(driverId),
        status: 'awaiting_driver' as const,
        expiresAt: { $gt: now },
      };
      const { skip, limit } = toSkipLimit(page);
      const [docs, total] = await Promise.all([
        BookingModel.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean<BookingDocument[]>()
          .exec(),
        BookingModel.countDocuments(filter).exec(),
      ]);
      return { docs, total };
    },

    async findById(bookingId, session) {
      return BookingModel.findById(bookingId)
        .session(session ?? null)
        .lean<BookingDocument>()
        .exec();
    },

    async findExpiredPending(now, limit) {
      // Uses migration v1 partial index `bookings.expiry_pending_partial`.
      return BookingModel.find({
        status: { $in: [...PENDING_APPROVAL_STATUSES] },
        expiresAt: { $lte: now },
      })
        .sort({ expiresAt: 1, _id: 1 })
        .limit(limit)
        .lean<BookingDocument[]>()
        .exec();
    },

    async transitionIfStatus({
      bookingId,
      driverId,
      fromStatuses,
      toStatus,
      requireNotExpiredAt,
      requireExpiredAt,
      set,
      session,
    }) {
      const filter: Record<string, unknown> = {
        _id: new Types.ObjectId(bookingId),
        status: { $in: [...fromStatuses] },
      };
      if (driverId) filter['driverId'] = new Types.ObjectId(driverId);
      if (requireNotExpiredAt) filter['expiresAt'] = { $gt: requireNotExpiredAt };
      if (requireExpiredAt) filter['expiresAt'] = { $lte: requireExpiredAt };

      return BookingModel.findOneAndUpdate(
        filter,
        { $set: { status: toStatus, ...set } },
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

/** Creates the Mongoose-backed repository for pickup OTP persistence and single-use verification. */
export function createPickupVerificationRepository(): PickupVerificationRepository {
  return {
    runInTransaction,

    async findById(bookingId, session) {
      return BookingModel.findById(bookingId)
        .session(session ?? null)
        .lean<BookingDocument>()
        .exec();
    },

    async saveOtpHash({ bookingId, passengerId, otpHash, issuedAt, session }) {
      return BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          passengerId: new Types.ObjectId(passengerId),
          status: 'confirmed',
        },
        {
          $set: {
            rideOtpHash: otpHash,
            rideOtpAttempts: 0,
            rideOtpIssuedAt: issuedAt,
          },
        },
        { ...(session ? { session } : {}), returnDocument: 'after' },
      )
        .lean<BookingDocument>()
        .exec();
    },

    async recordFailedAttempt({ bookingId, driverId, maxAttempts }) {
      const updated = await BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          driverId: new Types.ObjectId(driverId),
          status: 'confirmed',
          rideOtpAttempts: { $lt: maxAttempts },
        },
        { $inc: { rideOtpAttempts: 1 } },
        { returnDocument: 'after' },
      )
        .lean<{ rideOtpAttempts: number }>()
        .exec();
      return updated ? updated.rideOtpAttempts : null;
    },

    async markPickedUpIfOtpMatches({
      bookingId,
      driverId,
      expectedOtpHash,
      maxAttempts,
      pickedAt,
      session,
    }) {
      return BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          driverId: new Types.ObjectId(driverId),
          status: 'confirmed',
          rideOtpHash: expectedOtpHash,
          rideOtpAttempts: { $lt: maxAttempts },
        },
        {
          $set: {
            status: 'picked_up',
            pickedAt,
            rideOtpVerifiedAt: pickedAt,
          },
          $unset: { rideOtpHash: '' },
        },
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

/** Creates the Mongoose-backed repository for passenger drop recording and booking completion. */
export function createBookingCompletionRepository(): BookingCompletionRepository {
  return {
    runInTransaction,

    async findById(bookingId, session) {
      return BookingModel.findById(bookingId)
        .session(session ?? null)
        .lean<BookingDocument>()
        .exec();
    },

    async markCompletedIfPickedUp({
      bookingId,
      driverId,
      actualDistanceMeters,
      finalFareSnapshot,
      aboveHoldPaise,
      completedAt,
      session,
    }) {
      return BookingModel.findOneAndUpdate(
        {
          _id: new Types.ObjectId(bookingId),
          driverId: new Types.ObjectId(driverId),
          status: 'picked_up',
        },
        {
          $set: {
            status: 'completed',
            droppedAt: completedAt,
            completedAt,
            actualDistanceMeters,
            finalFareSnapshot,
            aboveHoldPaise,
          },
        },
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
