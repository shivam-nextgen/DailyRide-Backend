import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { PayoutService } from './payout.service.js';
import { requestPayoutBodySchema, type RequestPayoutBody } from './payouts.validation.js';

export interface PayoutsRouterDependencies {
  payouts: PayoutService;
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

export function createPayoutsRouter({ payouts, authenticate }: PayoutsRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');

  router.get('/driver/wallet', authenticate, driversOnly, async (req, res) => {
    const wallet = await payouts.getDriverWallet(currentUserId(req.auth));
    res.status(200).json(successBody(wallet, 'OK'));
  });

  router.post(
    '/driver/payouts',
    authenticate,
    driversOnly,
    validate({ body: requestPayoutBodySchema }),
    async (req, res) => {
      const body = req.body as RequestPayoutBody;
      const result = await payouts.requestPayout({
        driverId: currentUserId(req.auth),
        amountPaise: body.amount_paise,
        method: body.method,
        idempotencyKey: body.idempotency_key,
      });
      res
        .status(result.replayed ? 200 : 201)
        .json(
          successBody(result, result.replayed ? 'Payout request replayed' : 'Payout requested'),
        );
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
    authenticate: (_req, _res, next) => {
      next(new Error('Inert payouts dependencies cannot handle requests'));
    },
  };
}
