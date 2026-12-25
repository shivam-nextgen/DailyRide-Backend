import { Router, type RequestHandler } from 'express';
import { validateBody, validateParams, validateQuery } from '@/middlewares/validate.js';
import { createReviewController } from '../controllers/review.controller.js';
import type { ReviewService } from '../interfaces/review.interface.js';
import {
  listReviewsQuerySchema,
  reviewUserParamsSchema,
  submitReviewBodySchema,
} from '../validations/review.validation.js';

export interface ReviewsRouterDependencies {
  reviews: ReviewService;
  authenticate: RequestHandler;
}

/** Builds the flat Express router for ride review submission and public user review listing. */
export function createReviewsRouter({ reviews, authenticate }: ReviewsRouterDependencies): Router {
  const router = Router();
  const controller = createReviewController(reviews);

  router.post(
    '/reviews',
    authenticate,
    validateBody(submitReviewBodySchema),
    controller.submitReview,
  );

  router.get(
    '/users/:userId/reviews',
    authenticate,
    validateParams(reviewUserParamsSchema),
    validateQuery(listReviewsQuerySchema),
    controller.listUserReviews,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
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
