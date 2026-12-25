import type { RequestHandler } from 'express';
import { getAuthenticatedUserId } from '@/middlewares/request-auth.js';
import { successBody } from '@/utils/response.js';
import type { ReviewService } from '../interfaces/review.interface.js';
import type {
  ListReviewsQuery,
  ReviewUserParams,
  SubmitReviewBody,
} from '../validations/review.validation.js';

export interface ReviewController {
  submitReview: RequestHandler;
  listUserReviews: RequestHandler;
}

/** Creates HTTP controller handlers for user reviews. */
export function createReviewController(reviews: ReviewService): ReviewController {
  return {
    async submitReview(req, res) {
      const body = req.body as SubmitReviewBody;
      const review = await reviews.submitReview({
        bookingId: body.booking_id,
        reviewerId: getAuthenticatedUserId(req),
        rating: body.rating,
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
      });
      res.status(201).json(successBody(review, 'Review submitted'));
    },

    async listUserReviews(req, res) {
      const { userId } = req.params as ReviewUserParams;
      const query = req.query as unknown as ListReviewsQuery;
      const result = await reviews.listUserReviews({
        revieweeId: userId,
        page: query.page,
        limit: query.limit,
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  };
}
