import type { Types } from 'mongoose';
import { z } from 'zod';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { PayoutStatus } from '../../types/enums.js';

export const PayoutMethod = {
  values: ['bank_transfer', 'upi'] as const,
  schema: z.enum(['bank_transfer', 'upi']),
};
export type PayoutMethod = (typeof PayoutMethod.values)[number];

/**
 * Driver withdrawal / payout request record.
 * Reuses migration v1 indexes:
 * - `payoutRequests.driverId_createdAt`
 * - `payoutRequests.idempotencyKey_unique`
 * - `payoutRequests.gatewayPayoutId_unique_sparse`
 */
export interface PayoutRequest {
  driverId: Types.ObjectId;
  walletId: Types.ObjectId;
  amountPaise: number;
  status: PayoutStatus;
  method: PayoutMethod;
  gatewayPayoutId?: string | undefined;
  utr?: string | undefined;
  processedBy?: Types.ObjectId | undefined;
  processedAt?: Date | undefined;
  remarks?: string | undefined;
  idempotencyKey: string;
}

export type PayoutRequestDocument = PayoutRequest & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const payoutRequestSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    walletId: { ...refField('wallets'), immutable: true },
    amountPaise: { ...paiseField(), min: 1, immutable: true },
    status: enumField(PayoutStatus, { default: 'requested' }),
    method: { ...enumField(PayoutMethod, { default: 'bank_transfer' }), immutable: true },
    gatewayPayoutId: { type: String, trim: true, maxlength: 128 },
    utr: { type: String, trim: true, maxlength: 128 },
    processedBy: refField('admins', { required: false }),
    processedAt: { type: Date },
    remarks: { type: String, trim: true, maxlength: 500 },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 128,
      immutable: true,
    },
  },
  { collection: 'payoutRequests' },
);

lockFields(payoutRequestSchema, [
  'driverId',
  'walletId',
  'amountPaise',
  'method',
  'idempotencyKey',
]);

export const PayoutRequestModel = defineModel<PayoutRequest>('PayoutRequest', payoutRequestSchema);
