import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { ReviewService } from './review.service.js';
import {
  listReviewsQuerySchema,
  reviewUserParamsSchema,
  submitReviewBodySchema,
  type ListReviewsQuery,
  type SubmitReviewBody,
} from './review.validation.js';

export interface ReviewsRouterDependencies {
  reviews: ReviewService;
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

export function createReviewsRouter({ reviews, authenticate }: ReviewsRouterDependencies): Router {
  const router = Router();

  router.post(
    '/reviews',
    authenticate,
    validate({ body: submitReviewBodySchema }),
    async (req, res) => {
      const body = req.body as SubmitReviewBody;
      const review = await reviews.submitReview({
        bookingId: body.booking_id,
        reviewerId: currentUserId(req.auth),
        rating: body.rating,
        ...(body.comment !== undefined ? { comment: body.comment } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
      });
      res.status(201).json(successBody(review, 'Review submitted'));
    },
  );

  router.get(
    '/users/:userId/reviews',
    authenticate,
    validate({ params: reviewUserParamsSchema, query: listReviewsQuerySchema }),
    async (req, res) => {
      const { userId } = req.params as { userId: string };
      const query = req.query as unknown as ListReviewsQuery;
      const result = await reviews.listUserReviews({
        revieweeId: userId,
        page: query.page,
        limit: query.limit,
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
export function inertReviewsDependencies(): ReviewsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert reviews dependencies cannot handle requests');
  };
  return {
    reviews: {
      submitReview: unavailable,
      listUserReviews: unavailable,
      moderateReview: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert reviews dependencies cannot handle requests'));
    },
  };
}
