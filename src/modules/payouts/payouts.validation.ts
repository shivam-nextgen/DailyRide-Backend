import { z } from 'zod';
import { PayoutMethod } from './payout.model.js';
import { MAX_PAYOUT_PAISE, MIN_PAYOUT_PAISE } from './payout.service.js';

export const requestPayoutBodySchema = z
  .object({
    amount_paise: z
      .number()
      .int('Amount must be integer paise')
      .min(MIN_PAYOUT_PAISE, `Minimum payout is ${String(MIN_PAYOUT_PAISE)} paise`)
      .max(MAX_PAYOUT_PAISE, `Maximum payout is ${String(MAX_PAYOUT_PAISE)} paise`),
    method: PayoutMethod.schema.default('bank_transfer'),
    idempotency_key: z
      .string()
      .trim()
      .min(8, 'Idempotency key must be at least 8 characters')
      .max(128, 'Idempotency key must be at most 128 characters'),
  })
  .strict();

export type RequestPayoutBody = z.output<typeof requestPayoutBodySchema>;
