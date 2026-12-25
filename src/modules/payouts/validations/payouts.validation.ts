import { z } from 'zod';
import { MAX_PAYOUT_PAISE, MIN_PAYOUT_PAISE } from '../interfaces/payouts.interface.js';
import { PayoutMethod } from '../models/payout.model.js';

const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT_NUMBER_PATTERN = /^\d{9,18}$/;
const UPI_PATTERN = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z]{2,32}$/;

/** Request body schema for submitting a driver payout withdrawal request. */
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

/** Discriminated request body schema for saving a driver's bank account or UPI destination. */
export const upsertPayoutAccountSchema = z.discriminatedUnion('method', [
  z
    .object({
      method: z.literal('bank'),
      account_holder_name: z.string().trim().min(2).max(100),
      account_number: z
        .string()
        .trim()
        .regex(ACCOUNT_NUMBER_PATTERN, 'Enter a valid 9 to 18 digit bank account number'),
      ifsc_code: z
        .string()
        .trim()
        .transform((v) => v.toUpperCase())
        .pipe(z.string().regex(IFSC_PATTERN, 'Enter a valid 11-character IFSC code')),
    })
    .strict(),
  z
    .object({
      method: z.literal('upi'),
      upi_id: z
        .string()
        .trim()
        .transform((v) => v.toLowerCase())
        .pipe(z.string().regex(UPI_PATTERN, 'Enter a valid UPI ID, for example name@upi')),
    })
    .strict(),
]);

export type UpsertPayoutAccountInput = z.output<typeof upsertPayoutAccountSchema>;
