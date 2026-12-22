import type { Types } from 'mongoose';
import { z } from 'zod';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';

export const REVIEW_WINDOW_DAYS = 7;
export const REVIEW_WINDOW_MS = REVIEW_WINDOW_DAYS * 24 * 3600 * 1_000;
export const MAX_REVIEW_COMMENT_LENGTH = 500;
export const MAX_REVIEW_TAGS = 5;

export const ReviewDirection = {
  values: ['passenger_to_driver', 'driver_to_passenger'] as const,
  schema: z.enum(['passenger_to_driver', 'driver_to_passenger']),
};
export type ReviewDirection = (typeof ReviewDirection.values)[number];

export const ReviewModerationStatus = {
  values: ['visible', 'flagged', 'hidden'] as const,
  schema: z.enum(['visible', 'flagged', 'hidden']),
};
export type ReviewModerationStatus = (typeof ReviewModerationStatus.values)[number];

export const REVIEW_TAGS = [
  'polite',
  'safe_driving',
  'on_time',
  'clean_vehicle',
  'route_deviation',
  'late_arrival',
  'rude_behavior',
  'safety_concern',
] as const;
export type ReviewTag = (typeof REVIEW_TAGS)[number];

/**
 * Completed-ride review linking one booking participant (`reviewerId`) to the counterparty
 * (`revieweeId`). Uniqueness per `(bookingId, reviewerId)` is enforced by v1 index
 * `reviews.bookingId_reviewerId_unique`, and public pagination uses v17 index
 * `reviews.revieweeId_moderationStatus_createdAt`.
 */
export interface Review {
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
  moderatedBy?: Types.ObjectId | undefined;
  moderatedAt?: Date | undefined;
}

export type ReviewDocument = Review & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const reviewSchema = createSchema(
  {
    bookingId: { ...refField('bookings'), immutable: true },
    rideId: { ...refField('rides'), immutable: true },
    reviewerId: { ...refField('users'), immutable: true },
    revieweeId: { ...refField('users'), immutable: true },
    direction: { ...enumField(ReviewDirection), immutable: true },
    rating: { type: Number, required: true, min: 1, max: 5, immutable: true },
    comment: { type: String, trim: true, maxlength: MAX_REVIEW_COMMENT_LENGTH },
    tags: { type: [String], enum: REVIEW_TAGS, default: [] },
    moderationStatus: enumField(ReviewModerationStatus, { default: 'visible' }),
    moderationReason: { type: String, trim: true, maxlength: 200 },
    moderatedBy: { ...refField('admins', { required: false }) },
    moderatedAt: { type: Date },
  },
  { collection: 'reviews' },
);

lockFields(reviewSchema, [
  'bookingId',
  'rideId',
  'reviewerId',
  'revieweeId',
  'direction',
  'rating',
]);

export const ReviewModel = defineModel<Review>('Review', reviewSchema);

const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/i;
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_PATTERN = /(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/;
const ABUSE_TERMS = ['scam', 'fraud', 'idiot', 'bastard', 'abuse', 'threat', 'kill'];

export interface ModerationDecision {
  status: 'visible' | 'flagged';
  reason?: string | undefined;
}

/**
 * Deterministic pre-publish moderation rules protecting users from contact-info doxxing,
 * spam links, and abusive language. Flagged reviews remain stored for admin review (H02)
 * but stay hidden from public listings and rating averages until approved.
 */
export function evaluateReviewModeration(comment: string | undefined): ModerationDecision {
  if (!comment) return { status: 'visible' };
  const normalized = comment.toLowerCase();

  if (URL_PATTERN.test(comment)) {
    return { status: 'flagged', reason: 'contains_external_link' };
  }
  if (EMAIL_PATTERN.test(comment) || PHONE_PATTERN.test(comment)) {
    return { status: 'flagged', reason: 'contains_contact_info' };
  }
  if (ABUSE_TERMS.some((term) => new RegExp(`\\b${term}\\b`, 'i').test(normalized))) {
    return { status: 'flagged', reason: 'contains_abusive_language' };
  }
  return { status: 'visible' };
}

/** Computes the next running average rounded to 2 decimals without drifting negative. */
export function computeNextRatingAverage(
  currentAvg: number,
  currentCount: number,
  addedRating: number,
): { ratingAvg: number; ratingCount: number } {
  const safeCount = Math.max(0, Math.trunc(currentCount));
  const nextCount = safeCount + 1;
  const rawAvg = (currentAvg * safeCount + addedRating) / nextCount;
  const clamped = Math.min(5, Math.max(0, rawAvg));
  return {
    ratingAvg: Math.round(clamped * 100) / 100,
    ratingCount: nextCount,
  };
}
