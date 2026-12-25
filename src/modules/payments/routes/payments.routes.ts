import { Router, type RequestHandler } from 'express';
import { requireUserRole } from '@/middlewares/authorize.js';
import { validateBody } from '@/middlewares/validate.js';
import { createPaymentsController } from '../controllers/payments.controller.js';
import type { TopupService, WebhookService } from '../interfaces/payments.interface.js';
import {
  createTopupOrderBodySchema,
  verifyTopupBodySchema,
} from '../validations/payments.validation.js';

export interface PaymentsRouterDependencies {
  topups: TopupService;
  webhooks: WebhookService;
  authenticate: RequestHandler;
}

/** Builds the flat Express router for passenger wallet top-ups and Razorpay webhooks. */
export function createPaymentsRouter({
  topups,
  webhooks,
  authenticate,
}: PaymentsRouterDependencies): Router {
  const router = Router();
  const passengersOnly = requireUserRole('passenger');
  const controller = createPaymentsController({ topups, webhooks });

  // Public gateway webhook: relies on raw-body parser mounted BEFORE express.json() in app.ts.
  router.post('/payments/webhook', controller.handleWebhook);

  router.post(
    '/wallet/topup/create-order',
    authenticate,
    passengersOnly,
    validateBody(createTopupOrderBodySchema),
    controller.createTopupOrder,
  );

  router.post(
    '/wallet/topup/verify',
    authenticate,
    passengersOnly,
    validateBody(verifyTopupBodySchema),
    controller.verifyTopupCheckout,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
export function inertPaymentsDependencies(): PaymentsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert payments dependencies cannot handle requests');
  };
  return {
    topups: { createTopupOrder: unavailable, verifyTopupCheckout: unavailable },
    webhooks: { handleWebhook: unavailable },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert payments dependencies cannot handle requests'));
    },
  };
}
