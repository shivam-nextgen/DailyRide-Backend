import { Router, type RequestHandler } from 'express';
import { requireUserRole } from '@/middlewares/authorize.js';
import { validateBody } from '@/middlewares/validate.js';
import { createPayoutsController } from '../controllers/payouts.controller.js';
import type { PayoutAccountService, PayoutService } from '../interfaces/payouts.interface.js';
import {
  requestPayoutBodySchema,
  upsertPayoutAccountSchema,
} from '../validations/payouts.validation.js';

export interface PayoutsRouterDependencies {
  payouts: PayoutService;
  payoutAccounts?: PayoutAccountService;
  authenticate: RequestHandler;
}

/** Builds the flat Express router for driver wallet balance, payout requests, and payout accounts. */
export function createPayoutsRouter({
  payouts,
  payoutAccounts,
  authenticate,
}: PayoutsRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');
  const controller = createPayoutsController({ payouts, payoutAccounts });

  router.get('/driver/wallet', authenticate, driversOnly, controller.getDriverWallet);

  router.post(
    '/driver/payouts',
    authenticate,
    driversOnly,
    validateBody(requestPayoutBodySchema),
    controller.requestPayout,
  );

  router.get('/driver/payout-account', authenticate, driversOnly, controller.getPayoutAccount);

  router.put(
    '/driver/payout-account',
    authenticate,
    driversOnly,
    validateBody(upsertPayoutAccountSchema),
    controller.upsertPayoutAccount,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
export function inertPayoutsDependencies(): PayoutsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert payouts dependencies cannot handle requests');
  };
  return {
    payouts: {
      getDriverWallet: unavailable,
      requestPayout: unavailable,
      approveAndInitiatePayout: unavailable,
      rejectPayout: unavailable,
      handlePayoutWebhook: unavailable,
    },
    payoutAccounts: {
      get: unavailable,
      upsert: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert payouts dependencies cannot handle requests'));
    },
  };
}
