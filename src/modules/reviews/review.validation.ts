import { z } from 'zod';
import { MAX_REVIEW_COMMENT_LENGTH, MAX_REVIEW_TAGS, REVIEW_TAGS } from './review.model.js';

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export const submitReviewBodySchema = z
  .object({
    booking_id: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid booking ID'),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(1).max(MAX_REVIEW_COMMENT_LENGTH).optional(),
    tags: z.array(z.enum(REVIEW_TAGS)).max(MAX_REVIEW_TAGS).optional(),
  })
  .strict();

export type SubmitReviewBody = z.infer<typeof submitReviewBodySchema>;

export const reviewUserParamsSchema = z.object({
  userId: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid user ID'),
});

export const listReviewsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type ListReviewsQuery = z.infer<typeof listReviewsQuerySchema>;
