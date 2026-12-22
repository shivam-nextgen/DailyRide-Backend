import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import {
  createTopupOrderBodySchema,
  verifyTopupBodySchema,
  type CreateTopupOrderBody,
  type VerifyTopupBody,
} from './payments.validation.js';
import type { TopupService } from './topup.service.js';
import type { WebhookService } from './webhook.service.js';

export interface PaymentsRouterDependencies {
  topups: TopupService;
  webhooks: WebhookService;
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

export function createPaymentsRouter({
  topups,
  webhooks,
  authenticate,
}: PaymentsRouterDependencies): Router {
  const router = Router();
  const passengersOnly = requireUserRole('passenger');

  // Public gateway webhook: relies on raw-body parser mounted BEFORE express.json() in app.ts.
  router.post('/payments/webhook', async (req, res) => {
    if (!Buffer.isBuffer(req.body)) {
      throw new AppError('BAD_REQUEST', 'Raw webhook body is required');
    }
    const signature = req.get('x-razorpay-signature') ?? '';
    const eventIdHeader = req.get('x-razorpay-event-id');
    const result = await webhooks.handleWebhook({
      rawBody: req.body,
      signature,
      ...(eventIdHeader ? { eventIdHeader } : {}),
    });
    res.status(200).json(successBody(result, 'OK'));
  });

  router.post(
    '/wallet/topup/create-order',
    authenticate,
    passengersOnly,
    validate({ body: createTopupOrderBodySchema }),
    async (req, res) => {
      const body = req.body as CreateTopupOrderBody;
      const result = await topups.createTopupOrder({
        userId: currentUserId(req.auth),
        amountPaise: body.amount_paise,
        idempotencyKey: body.idempotency_key,
      });
      res.status(result.replayed ? 200 : 201).json(successBody(result, 'Top-up order ready'));
    },
  );

  router.post(
    '/wallet/topup/verify',
    authenticate,
    passengersOnly,
    validate({ body: verifyTopupBodySchema }),
    async (req, res) => {
      const body = req.body as VerifyTopupBody;
      const result = await topups.verifyTopupCheckout({
        userId: currentUserId(req.auth),
        gatewayOrderId: body.razorpay_order_id,
        gatewayPaymentId: body.razorpay_payment_id,
        signature: body.razorpay_signature,
      });
      res.status(200).json(successBody(result, 'Top-up verified'));
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
