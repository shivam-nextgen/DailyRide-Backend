import { z } from 'zod';
import { idSchema } from '@/types/ids.js';
import { MAX_REVIEW_COMMENT_LENGTH, MAX_REVIEW_TAGS, REVIEW_TAGS } from '../models/review.model.js';

/** Request body schema for submitting a completed-ride review. */
export const submitReviewBodySchema = z
  .object({
    booking_id: idSchema<'Booking'>(),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(1).max(MAX_REVIEW_COMMENT_LENGTH).optional(),
    tags: z.array(z.enum(REVIEW_TAGS)).max(MAX_REVIEW_TAGS).optional(),
  })
  .strict();

export type SubmitReviewBody = z.output<typeof submitReviewBodySchema>;

/** Route params schema for listing a user's public reviews. */
export const reviewUserParamsSchema = z.object({
  userId: idSchema<'User'>(),
});

export type ReviewUserParams = z.output<typeof reviewUserParamsSchema>;

/** Query params schema for paginated user reviews. */
export const listReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type ListReviewsQuery = z.output<typeof listReviewsQuerySchema>;
