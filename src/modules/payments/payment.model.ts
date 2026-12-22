import type { Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { Currency, GatewayPaymentStatus } from '../../types/enums.js';
import { z } from 'zod';

export const PaymentPurpose = {
  values: ['wallet_topup', 'other'] as const,
  schema: z.enum(['wallet_topup', 'other']),
};
export type PaymentPurpose = (typeof PaymentPurpose.values)[number];

export const PaymentGatewayName = {
  values: ['razorpay'] as const,
  schema: z.enum(['razorpay']),
};
export type PaymentGatewayName = (typeof PaymentGatewayName.values)[number];

/**
 * Payment gateway order and capture record (wallet top-ups, etc.).
 * Reuses migration v1 indexes:
 * - `gatewayOrderId_unique_sparse`
 * - `gatewayPaymentId_unique_sparse`
 * - `idempotencyKey_unique`
 * - `userId_createdAt`
 */
export interface Payment {
  userId: Types.ObjectId;
  bookingId?: Types.ObjectId | undefined;
  purpose: PaymentPurpose;
  gateway: PaymentGatewayName;
  gatewayOrderId?: string | undefined;
  gatewayPaymentId?: string | undefined;
  amountPaise: number;
  currency: Currency;
  status: GatewayPaymentStatus;
  method?: string | undefined;
  failureReason?: string | undefined;
  idempotencyKey: string;
  rawResponseRedacted?: Record<string, unknown> | undefined;
}

export type PaymentDocument = Payment & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const paymentSchema = createSchema(
  {
    userId: { ...refField('users'), immutable: true },
    bookingId: { ...refField('bookings', { required: false }), immutable: true },
    purpose: { ...enumField(PaymentPurpose), immutable: true },
    gateway: { ...enumField(PaymentGatewayName, { default: 'razorpay' }), immutable: true },
    gatewayOrderId: { type: String, trim: true, maxlength: 128 },
    gatewayPaymentId: { type: String, trim: true, maxlength: 128 },
    amountPaise: { ...paiseField(), min: 1, immutable: true },
    currency: { ...enumField(Currency, { default: 'INR' }), immutable: true },
    status: enumField(GatewayPaymentStatus, { default: 'created' }),
    method: { type: String, trim: true, maxlength: 64 },
    failureReason: { type: String, trim: true, maxlength: 500 },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 128,
      immutable: true,
    },
    rawResponseRedacted: { type: Object },
  },
  { collection: 'payments' },
);

lockFields(paymentSchema, ['userId', 'bookingId', 'purpose', 'gateway', 'amountPaise', 'currency']);

export const PaymentModel = defineModel<Payment>('Payment', paymentSchema);
