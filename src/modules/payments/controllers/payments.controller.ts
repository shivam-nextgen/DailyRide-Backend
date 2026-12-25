import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedUserId } from '@/middlewares/request-auth.js';
import { successBody } from '@/utils/response.js';
import type { TopupService, WebhookService } from '../interfaces/payments.interface.js';
import type { CreateTopupOrderBody, VerifyTopupBody } from '../validations/payments.validation.js';

export interface PaymentsController {
  handleWebhook: RequestHandler;
  createTopupOrder: RequestHandler;
  verifyTopupCheckout: RequestHandler;
}

/** Creates HTTP controller handlers for wallet top-up orders, verification, and payment webhooks. */
export function createPaymentsController(deps: {
  topups: TopupService;
  webhooks: WebhookService;
}): PaymentsController {
  const { topups, webhooks } = deps;

  return {
    async handleWebhook(req, res) {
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
    },

    async createTopupOrder(req, res) {
      const body = req.body as CreateTopupOrderBody;
      const result = await topups.createTopupOrder({
        userId: getAuthenticatedUserId(req),
        amountPaise: body.amount_paise,
        idempotencyKey: body.idempotency_key,
      });
      res.status(result.replayed ? 200 : 201).json(successBody(result, 'Top-up order ready'));
    },

    async verifyTopupCheckout(req, res) {
      const body = req.body as VerifyTopupBody;
      const result = await topups.verifyTopupCheckout({
        userId: getAuthenticatedUserId(req),
        gatewayOrderId: body.razorpay_order_id,
        gatewayPaymentId: body.razorpay_payment_id,
        signature: body.razorpay_signature,
      });
      res.status(200).json(successBody(result, 'Top-up verified'));
    },
  };
}
