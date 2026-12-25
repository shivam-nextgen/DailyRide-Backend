import { Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { isObjectIdString } from '@/types/ids.js';
import { evaluateReviewModeration } from '../helpers/review-moderation.helper.js';
import type {
  PublicReviewDto,
  ReviewDto,
  ReviewRecord,
  ReviewRepository,
  ReviewService,
} from '../interfaces/review.interface.js';
import { REVIEW_WINDOW_MS, type ReviewDirection } from '../models/review.model.js';
import { createReviewRepository } from '../repositories/review.repository.js';

export const DEFAULT_REVIEWS_LIMIT = 20;
export const MAX_REVIEWS_LIMIT = 50;

function toDto(doc: ReviewRecord): ReviewDto {
  return {
    id: doc._id.toHexString(),
    bookingId: doc.bookingId.toHexString(),
    rideId: doc.rideId.toHexString(),
    reviewerId: doc.reviewerId.toHexString(),
    revieweeId: doc.revieweeId.toHexString(),
    direction: doc.direction,
    rating: doc.rating,
    comment: doc.comment ?? null,
    tags: [...doc.tags],
    moderationStatus: doc.moderationStatus,
    createdAt: doc.createdAt.toISOString(),
  };
}

function toPublicDto(doc: ReviewRecord): PublicReviewDto {
  return {
    id: doc._id.toHexString(),
    direction: doc.direction,
    rating: doc.rating,
    comment: doc.comment ?? null,
    tags: [...doc.tags],
    createdAt: doc.createdAt.toISOString(),
  };
}

/** Creates the reviews business service handling submission, moderation, and public listing. */
export function createReviewService(
  deps: { repository?: ReviewRepository; clock?: () => Date } = {},
): ReviewService {
  const repository = deps.repository ?? createReviewRepository();
  const now = deps.clock ?? (() => new Date());

  return {
    async submitReview(input) {
      const booking = await repository.findBookingById(input.bookingId);
      // Uniform 404 prevents third parties from probing whether a booking ID exists.
      if (
        !booking ||
        (booking.passengerId !== input.reviewerId && booking.driverId !== input.reviewerId)
      ) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }

      if (booking.status !== 'completed') {
        throw new AppError('CONFLICT', 'Only completed rides can be reviewed');
      }

      if (booking.completedAt) {
        const ageMs = now().getTime() - booking.completedAt.getTime();
        if (ageMs > REVIEW_WINDOW_MS) {
          throw new AppError('CONFLICT', 'The 7-day review window for this booking has expired');
        }
      }

      const isPassenger = booking.passengerId === input.reviewerId;
      const direction: ReviewDirection = isPassenger
        ? 'passenger_to_driver'
        : 'driver_to_passenger';
      const revieweeId = isPassenger ? booking.driverId : booking.passengerId;
      const trimmedComment = input.comment?.trim() || undefined;
      const moderation = evaluateReviewModeration(trimmedComment);

      let created: ReviewRecord;
      try {
        created = await repository.createReview({
          bookingId: new Types.ObjectId(booking._id),
          rideId: new Types.ObjectId(booking.rideId),
          reviewerId: new Types.ObjectId(input.reviewerId),
          revieweeId: new Types.ObjectId(revieweeId),
          direction,
          rating: input.rating,
          ...(trimmedComment ? { comment: trimmedComment } : {}),
          tags: input.tags ? [...new Set(input.tags)] : [],
          moderationStatus: moderation.status,
          ...(moderation.reason ? { moderationReason: moderation.reason } : {}),
        });
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          throw new AppError('CONFLICT', 'You have already reviewed this booking');
        }
        throw err;
      }

      if (moderation.status === 'visible') {
        await repository.incrementUserRating(revieweeId, input.rating);
      }

      return toDto(created);
    },

    async listUserReviews(input) {
      if (!isObjectIdString(input.revieweeId)) {
        throw new AppError('NOT_FOUND', 'User not found');
      }
      const page = Math.max(1, Math.trunc(input.page ?? 1));
      const limit = Math.min(
        MAX_REVIEWS_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_REVIEWS_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const { items, total } = await repository.listVisibleByReviewee(
        input.revieweeId,
        skip,
        limit,
      );
      return {
        items: items.map(toPublicDto),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async moderateReview(input) {
      const existing = await repository.findReviewById(input.reviewId);
      if (!existing) {
        throw new AppError('NOT_FOUND', 'Review not found');
      }
      const previousStatus = existing.moderationStatus;
      const updated = await repository.updateModerationStatus(
        input.reviewId,
        previousStatus,
        input.decision,
        input.adminId,
        now(),
        input.reason?.trim() || undefined,
      );
      if (!updated) {
        throw new AppError('CONFLICT', 'Review moderation status was modified concurrently');
      }
      // Count rating once when a previously flagged/hidden review transitions atomically to visible.
      if (previousStatus !== 'visible' && input.decision === 'visible') {
        await repository.incrementUserRating(updated.revieweeId.toHexString(), updated.rating);
      }
      return toDto(updated);
    },
  };
}
