import { z } from 'zod';
import { MAX_TOPUP_PAISE, MIN_TOPUP_PAISE } from '../interfaces/payments.interface.js';

/** Request body schema for creating a Razorpay wallet top-up order. */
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

/** Request body schema for verifying a Razorpay checkout completion. */
export const verifyTopupBodySchema = z
  .object({
    razorpay_order_id: z.string().trim().min(1).max(128),
    razorpay_payment_id: z.string().trim().min(1).max(128),
    razorpay_signature: z.string().trim().min(1).max(256),
  })
  .strict();

export type CreateTopupOrderBody = z.output<typeof createTopupOrderBodySchema>;
export type VerifyTopupBody = z.output<typeof verifyTopupBodySchema>;

export const paymentEntitySchema = z.object({
  id: z.string().min(1).optional(),
  order_id: z.string().min(1).optional(),
  amount: z.number().int().positive().optional(),
  currency: z.string().min(1).optional(),
  status: z.string().optional(),
  method: z.string().max(64).optional(),
  error_code: z.string().max(64).optional(),
  error_description: z.string().max(500).optional(),
});

export const orderEntitySchema = z.object({
  id: z.string().min(1).optional(),
  amount: z.number().int().positive().optional(),
  currency: z.string().min(1).optional(),
  status: z.string().optional(),
});

/** Structural validation schema for incoming Razorpay webhook payloads. */
export const razorpayWebhookSchema = z.object({
  event: z.string().min(1).max(128),
  payload: z
    .object({
      payment: z.object({ entity: paymentEntitySchema }).optional(),
      order: z.object({ entity: orderEntitySchema }).optional(),
    })
    .optional(),
});
