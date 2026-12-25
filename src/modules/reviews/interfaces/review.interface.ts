import type { Types } from 'mongoose';
import type { ReviewDirection, ReviewModerationStatus, ReviewTag } from '../models/review.model.js';

/** Minimal booking projection required to validate review eligibility and participants. */
export interface ReviewBookingLookup {
  _id: string;
  rideId: string;
  passengerId: string;
  driverId: string;
  status: string;
  completedAt?: Date | undefined;
}

/** Input persisted when creating a new review record. */
export interface CreateReviewRecord {
  bookingId: Types.ObjectId;
  rideId: Types.ObjectId;
  reviewerId: Types.ObjectId;
  revieweeId: Types.ObjectId;
  direction: ReviewDirection;
  rating: number;
  comment?: string | undefined;
  tags: ReviewTag[];
  moderationStatus: ReviewModerationStatus;
  moderationReason?: string | undefined;
}

/** Stored review document shape returned by repository queries. */
export interface ReviewRecord extends CreateReviewRecord {
  _id: Types.ObjectId;
  moderatedBy?: Types.ObjectId | undefined;
  moderatedAt?: Date | undefined;
  createdAt: Date;
  updatedAt: Date;
}

/** Full review DTO returned to the author or admin moderation workflows. */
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

/** Public review DTO omitting reviewer, booking, and ride identifiers to protect privacy. */
export interface PublicReviewDto {
  id: string;
  direction: ReviewDirection;
  rating: number;
  comment: string | null;
  tags: ReviewTag[];
  createdAt: string;
}

/** Input for submitting a completed-ride review. */
export interface SubmitReviewInput {
  bookingId: string;
  reviewerId: string;
  rating: number;
  comment?: string | undefined;
  tags?: ReviewTag[] | undefined;
}

/** Input for listing public reviews received by a user. */
export interface ListUserReviewsInput {
  revieweeId: string;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Paginated public review list response shape matching OpenAPI contract. */
export interface PaginatedReviewsDto {
  items: PublicReviewDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

/** Input for admin moderation of a flagged/visible review. */
export interface ModerateReviewInput {
  reviewId: string;
  decision: 'visible' | 'hidden';
  adminId: string;
  reason?: string | undefined;
}

/** Persistence port for the reviews module. */
export interface ReviewRepository {
  /** Fetches minimal booking fields for eligibility checks, or `null` if not found. */
  findBookingById(bookingId: string): Promise<ReviewBookingLookup | null>;
  /** Persists a new review document (enforces unique `(bookingId, reviewerId)` index). */
  createReview(doc: CreateReviewRecord): Promise<ReviewRecord>;
  /** Recomputes and stores the reviewee's running average rating and count. */
  incrementUserRating(userId: string, rating: number): Promise<void>;
  /** Lists visible reviews for `revieweeId`, newest first. */
  listVisibleByReviewee(
    revieweeId: string,
    skip: number,
    limit: number,
  ): Promise<{ items: ReviewRecord[]; total: number }>;
  /** Fetches a single review by ID, or `null` if not found. */
  findReviewById(reviewId: string): Promise<ReviewRecord | null>;
  /** Atomically transitions moderation status if `expectedStatus` still matches. */
  updateModerationStatus(
    reviewId: string,
    expectedStatus: ReviewModerationStatus,
    status: 'visible' | 'hidden',
    adminId: string,
    moderatedAt: Date,
    reason?: string,
  ): Promise<ReviewRecord | null>;
}

/** Public service contract for submitting, listing, and moderating reviews. */
export interface ReviewService {
  /** Submits a participant review within the 7-day post-completion window. */
  submitReview(input: SubmitReviewInput): Promise<ReviewDto>;
  /** Lists visible public reviews for a user. */
  listUserReviews(input: ListUserReviewsInput): Promise<PaginatedReviewsDto>;
  /** Transitions a review between visible/flagged/hidden states and updates rating if newly visible. */
  moderateReview(input: ModerateReviewInput): Promise<ReviewDto>;
}
