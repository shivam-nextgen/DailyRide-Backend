import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import { BookingModel } from '../bookings/booking.model.js';
import { UserModel } from '../users/user.model.js';
import {
  computeNextRatingAverage,
  evaluateReviewModeration,
  REVIEW_WINDOW_MS,
  ReviewModel,
  type Review,
  type ReviewDirection,
  type ReviewDocument,
  type ReviewModerationStatus,
  type ReviewTag,
} from './review.model.js';

export const DEFAULT_REVIEWS_LIMIT = 20;
export const MAX_REVIEWS_LIMIT = 50;

export interface ReviewBookingLookup {
  _id: string;
  rideId: string;
  passengerId: string;
  driverId: string;
  status: string;
  completedAt?: Date | undefined;
}

export interface ReviewDto {
  id: string;
  bookingId: string;
  rideId: string;
  reviewerId: string;
  revieweeId: string;
  direction: ReviewDirection;
  rating: number;
  comment: string | null;
  tags: ReviewTag[];
  moderationStatus: ReviewModerationStatus;
  createdAt: string;
}

export interface PublicReviewDto {
  id: string;
  direction: ReviewDirection;
  rating: number;
  comment: string | null;
  tags: ReviewTag[];
  createdAt: string;
}

export interface SubmitReviewInput {
  bookingId: string;
  reviewerId: string;
  rating: number;
  comment?: string | undefined;
  tags?: ReviewTag[] | undefined;
}

export interface ListUserReviewsInput {
  revieweeId: string;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface PaginatedPublicReviews {
  items: PublicReviewDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

export interface ModerateReviewInput {
  reviewId: string;
  decision: 'visible' | 'hidden';
  adminId: string;
  reason?: string | undefined;
}

export interface ReviewStore {
  findBookingById(bookingId: string): Promise<ReviewBookingLookup | null>;
  createReview(doc: Review): Promise<ReviewDocument>;
  incrementUserRating(userId: string, rating: number): Promise<void>;
  listVisibleByReviewee(
    revieweeId: string,
    skip: number,
    limit: number,
  ): Promise<{ items: ReviewDocument[]; total: number }>;
  findReviewById(reviewId: string): Promise<ReviewDocument | null>;
  updateModerationStatus(
    reviewId: string,
    expectedStatus: ReviewModerationStatus,
    status: 'visible' | 'hidden',
    adminId: string,
    moderatedAt: Date,
    reason?: string,
  ): Promise<ReviewDocument | null>;
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 11000
  );
}

const defaultStore: ReviewStore = {
  async findBookingById(bookingId) {
    if (!Types.ObjectId.isValid(bookingId)) return null;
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
    return created.toObject() as unknown as ReviewDocument;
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
        .lean<ReviewDocument[]>()
        .exec(),
      ReviewModel.countDocuments(filter).exec(),
    ]);
    return { items, total };
  },
  async findReviewById(reviewId) {
    if (!Types.ObjectId.isValid(reviewId)) return null;
    return ReviewModel.findById(reviewId).lean<ReviewDocument>().exec();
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
      .lean<ReviewDocument>()
      .exec();
  },
};

function toDto(doc: ReviewDocument): ReviewDto {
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

function toPublicDto(doc: ReviewDocument): PublicReviewDto {
  return {
    id: doc._id.toHexString(),
    direction: doc.direction,
    rating: doc.rating,
    comment: doc.comment ?? null,
    tags: [...doc.tags],
    createdAt: doc.createdAt.toISOString(),
  };
}

export interface ReviewService {
  submitReview(input: SubmitReviewInput): Promise<ReviewDto>;
  listUserReviews(input: ListUserReviewsInput): Promise<PaginatedPublicReviews>;
  moderateReview(input: ModerateReviewInput): Promise<ReviewDto>;
}

export function createReviewService(
  deps: { store?: ReviewStore; clock?: () => Date } = {},
): ReviewService {
  const store = deps.store ?? defaultStore;
  const now = deps.clock ?? (() => new Date());

  return {
    async submitReview(input) {
      const booking = await store.findBookingById(input.bookingId);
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

      let created: ReviewDocument;
      try {
        created = await store.createReview({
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
        await store.incrementUserRating(revieweeId, input.rating);
      }

      return toDto(created);
    },

    async listUserReviews(input) {
      if (!Types.ObjectId.isValid(input.revieweeId)) {
        throw new AppError('NOT_FOUND', 'User not found');
      }
      const page = Math.max(1, Math.trunc(input.page ?? 1));
      const limit = Math.min(
        MAX_REVIEWS_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_REVIEWS_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const { items, total } = await store.listVisibleByReviewee(input.revieweeId, skip, limit);
      return {
        items: items.map(toPublicDto),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async moderateReview(input) {
      const existing = await store.findReviewById(input.reviewId);
      if (!existing) {
        throw new AppError('NOT_FOUND', 'Review not found');
      }
      const previousStatus = existing.moderationStatus;
      const updated = await store.updateModerationStatus(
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
        await store.incrementUserRating(updated.revieweeId.toHexString(), updated.rating);
      }
      return toDto(updated);
    },
  };
}
