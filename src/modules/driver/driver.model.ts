import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { KycStatus, ReviewReasonCode } from '../../types/enums.js';
import { MAX_REASON_LENGTH } from './kyc-status.js';

/**
 * A driver's operating profile. One per driver account (unique index `userId_unique`). Identity details (name,
 * date of birth, language) stay on the user. Documents (C07), vehicles (C09) and bank details (payout task)
 * are separate collections or later additions.
 */
export interface DriverProfile {
  userId: Types.ObjectId;
  /** Only changes through `transitionKycStatus`, which follows the state machine in kyc-status.ts. */
  kycStatus: KycStatus;
  /** Why the driver was rejected or suspended. Shown to the driver. */
  rejectionReason?: string | undefined;
  /** The stable code of the reason, so apps can show it in the driver's language. */
  rejectionReasonCode?: ReviewReasonCode | undefined;
  approvedBy?: Types.ObjectId | undefined;
  approvedAt?: Date | undefined;
  totalRides: number;
  totalEarningsPaise: number;
  cancellationStrikeCount: number;
}

export type DriverProfileDocument = DriverProfile & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const driverProfileSchema = createSchema(
  {
    userId: { ...refField('users'), immutable: true },
    kycStatus: enumField(KycStatus, { default: 'incomplete' }),
    rejectionReason: { type: String, trim: true, maxlength: MAX_REASON_LENGTH },
    rejectionReasonCode: enumField(ReviewReasonCode, { required: false }),
    approvedBy: refField('admins', { required: false }),
    approvedAt: { type: Date },
    totalRides: countField({ default: 0 }),
    totalEarningsPaise: paiseField({ default: 0 }),
    cancellationStrikeCount: countField({ default: 0 }),
  },
  { collection: 'driverProfiles' },
);

// A profile belongs to one driver for good.
lockFields(driverProfileSchema, ['userId']);

export const DriverProfileModel = defineModel<DriverProfile>('DriverProfile', driverProfileSchema);
