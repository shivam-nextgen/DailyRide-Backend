import { Types } from 'mongoose';
import { BookingModel } from '@/modules/bookings/booking.model.js';
import { UserModel } from '@/modules/users/user.model.js';
import { isObjectIdString } from '@/types/ids.js';
import { computeNextRatingAverage } from '../helpers/review-moderation.helper.js';
import type { ReviewRecord, ReviewRepository } from '../interfaces/review.interface.js';
import { ReviewModel } from '../models/review.model.js';

/** Creates the Mongoose-backed repository for completed-ride reviews. */
export function createReviewRepository(): ReviewRepository {
  return {
    async findBookingById(bookingId) {
      if (!isObjectIdString(bookingId)) return null;
      const doc = await BookingModel.findById(bookingId)
        .select({ rideId: 1, passengerId: 1, driverId: 1, status: 1, completedAt: 1 })
        .lean()
        .exec();
      if (!doc) return null;
      return {
        _id: doc._id.toHexString(),
        rideId: doc.rideId.toHexString(),
        passengerId: doc.passengerId.toHexString(),
        driverId: doc.driverId.toHexString(),
        status: doc.status,
        completedAt: doc.completedAt,
      };
    },

    async createReview(doc) {
      const created = await ReviewModel.create(doc);
      return created.toObject() as unknown as ReviewRecord;
    },

    async incrementUserRating(userId, rating) {
      const user = await UserModel.findById(userId)
        .select({ ratingAvg: 1, ratingCount: 1 })
        .lean()
        .exec();
      if (!user) return;
      const next = computeNextRatingAverage(user.ratingAvg, user.ratingCount, rating);
      await UserModel.updateOne(
        { _id: user._id },
        { $set: { ratingAvg: next.ratingAvg, ratingCount: next.ratingCount } },
      ).exec();
    },

    async listVisibleByReviewee(revieweeId, skip, limit) {
      const filter = {
        revieweeId: new Types.ObjectId(revieweeId),
        moderationStatus: 'visible' as const,
      };
      const [items, total] = await Promise.all([
        ReviewModel.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<ReviewRecord[]>()
          .exec(),
        ReviewModel.countDocuments(filter).exec(),
      ]);
      return { items, total };
    },

    async findReviewById(reviewId) {
      if (!isObjectIdString(reviewId)) return null;
      return ReviewModel.findById(reviewId).lean<ReviewRecord>().exec();
    },

    async updateModerationStatus(reviewId, expectedStatus, status, adminId, moderatedAt, reason) {
      return ReviewModel.findOneAndUpdate(
        { _id: new Types.ObjectId(reviewId), moderationStatus: expectedStatus },
        {
          $set: {
            moderationStatus: status,
            moderatedBy: new Types.ObjectId(adminId),
            moderatedAt,
            ...(reason ? { moderationReason: reason } : {}),
          },
        },
        { returnDocument: 'after' },
      )
        .lean<ReviewRecord>()
        .exec();
    },
  };
}
