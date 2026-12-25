import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '@/database/index.js';
import { KycStatus, ReviewReasonCode } from '@/types/enums.js';
import { MAX_REASON_LENGTH } from '../helpers/kyc-status.helper.js';

/**
 * A driver's operating profile (`driverProfiles`). One per driver user account (`userId_unique`).
 * Tracks KYC review lifecycle, cumulative completed rides, earnings, and cancellation strikes.
 */
export interface DriverProfile {
  userId: Types.ObjectId;
  /** Changed only via `DriverService.transitionKycStatus`. */
  kycStatus: KycStatus;
  rejectionReason?: string | undefined;
  rejectionReasonCode?: ReviewReasonCode | undefined;
  approvedBy?: Types.ObjectId | undefined;
  approvedAt?: Date | undefined;
  totalRides: number;
  totalEarningsPaise: number;
  cancellationStrikeCount: number;
}

/** Hydrated lean or Mongoose document shape for `DriverProfile`. */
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

lockFields(driverProfileSchema, ['userId']);

/** Mongoose model for driver KYC and telemetry profiles (`driverProfiles`). */
export const DriverProfileModel = defineModel<DriverProfile>('DriverProfile', driverProfileSchema);
