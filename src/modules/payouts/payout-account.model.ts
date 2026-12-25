import type { Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';

export type PayoutAccountMethod = 'bank' | 'upi';
export type PayoutAccountVerificationStatus = 'pending' | 'verified' | 'rejected';

/**
 * A driver's saved payout destination (Bank Account or UPI ID) collected in onboarding step 7.
 * One active payout account per driver (`driverId_unique`). Account numbers are encrypted at rest
 * with AES-256-GCM and never returned unmasked in normal driver APIs.
 */
export interface DriverPayoutAccount {
  driverId: Types.ObjectId;
  method: PayoutAccountMethod;
  accountHolderName?: string | undefined;
  /** AES-256-GCM encrypted, bound to `driverId`. Excluded from queries unless asked for. */
  accountNumberEncrypted?: string | undefined;
  accountNumberLast4?: string | undefined;
  ifscCode?: string | undefined;
  upiId?: string | undefined;
  verificationStatus: PayoutAccountVerificationStatus;
  rejectionReason?: string | undefined;
}

export type DriverPayoutAccountDocument = DriverPayoutAccount & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const driverPayoutAccountSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    method: { type: String, required: true, enum: ['bank', 'upi'] },
    accountHolderName: { type: String, trim: true, maxlength: 100 },
    accountNumberEncrypted: { type: String, select: false },
    accountNumberLast4: { type: String, match: /^\d{4}$/ },
    ifscCode: { type: String, trim: true, uppercase: true, match: /^[A-Z]{4}0[A-Z0-9]{6}$/ },
    upiId: { type: String, trim: true, lowercase: true, maxlength: 120 },
    verificationStatus: {
      type: String,
      required: true,
      enum: ['pending', 'verified', 'rejected'],
      default: 'pending',
    },
    rejectionReason: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'driverPayoutAccounts' },
);

lockFields(driverPayoutAccountSchema, ['driverId']);

export const DriverPayoutAccountModel = defineModel<DriverPayoutAccount>(
  'DriverPayoutAccount',
  driverPayoutAccountSchema,
);
