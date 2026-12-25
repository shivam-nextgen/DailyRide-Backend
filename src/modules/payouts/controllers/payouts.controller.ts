import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedUserId } from '@/middlewares/request-auth.js';
import { successBody } from '@/utils/response.js';
import type { PayoutAccountService, PayoutService } from '../interfaces/payouts.interface.js';
import type {
  RequestPayoutBody,
  UpsertPayoutAccountInput,
} from '../validations/payouts.validation.js';

export interface PayoutsController {
  getDriverWallet: RequestHandler;
  requestPayout: RequestHandler;
  getPayoutAccount: RequestHandler;
  upsertPayoutAccount: RequestHandler;
}

/** Creates HTTP controller handlers for driver wallet reads, payout requests, and payout accounts. */
export function createPayoutsController(deps: {
  payouts: PayoutService;
  payoutAccounts?: PayoutAccountService | undefined;
}): PayoutsController {
  const { payouts, payoutAccounts } = deps;

  return {
    async getDriverWallet(req, res) {
      const wallet = await payouts.getDriverWallet(getAuthenticatedUserId(req));
      res.status(200).json(successBody(wallet, 'OK'));
    },

    async requestPayout(req, res) {
      const body = req.body as RequestPayoutBody;
      const result = await payouts.requestPayout({
        driverId: getAuthenticatedUserId(req),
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

    async getPayoutAccount(req, res) {
      if (!payoutAccounts) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Payout accounts are not configured.');
      }
      const account = await payoutAccounts.get(getAuthenticatedUserId(req));
      res.status(200).json(successBody(account, 'OK'));
    },

    async upsertPayoutAccount(req, res) {
      if (!payoutAccounts) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Payout accounts are not configured.');
      }
      const account = await payoutAccounts.upsert(
        getAuthenticatedUserId(req),
        req.body as UpsertPayoutAccountInput,
      );
      res.status(200).json(successBody(account, 'Payout account saved'));
    },
  };
}
