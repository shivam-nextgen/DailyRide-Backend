import { z } from 'zod';
import { MAX_TOPUP_PAISE, MIN_TOPUP_PAISE } from './topup.service.js';

export const createTopupOrderBodySchema = z
  .object({
    amount_paise: z
      .number()
      .int('Amount must be integer paise')
      .min(MIN_TOPUP_PAISE, `Minimum top-up is ${String(MIN_TOPUP_PAISE)} paise`)
      .max(MAX_TOPUP_PAISE, `Maximum top-up is ${String(MAX_TOPUP_PAISE)} paise`),
    idempotency_key: z
      .string()
      .trim()
      .min(8, 'Idempotency key must be at least 8 characters')
      .max(128, 'Idempotency key must be at most 128 characters'),
  })
  .strict();

export const verifyTopupBodySchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(128),
    razorpay_payment_id: z.string().trim().min(1).max(128),
    razorpay_signature: z.string().trim().min(1).max(256),
  })
  .strict();

export type CreateTopupOrderBody = z.output<typeof createTopupOrderBodySchema>;
export type VerifyTopupBody = z.output<typeof verifyTopupBodySchema>;
