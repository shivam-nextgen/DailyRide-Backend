import { countField, createSchema, defineModel, enumField, lockFields } from '@/database/index.js';
import { UserRole } from '@/types/enums.js';

/** Stored OTP verification document shape (at most one live unused code per mobile/purpose/role). */
export interface OtpVerificationRecord {
  /** E.164, for example +919876543210. */
  mobile: string;
  purpose: 'login';
  appRole: UserRole;
  /** HMAC of the code, never the code itself. Excluded from queries unless asked for. */
  otpHash: string;
  expiresAt: Date;
  /** Wrong or right guesses made against this code so far. */
  attempts: number;
  /** True once the code was used, replaced by a newer one, expired, or locked. */
  isUsed: boolean;
  usedAt?: Date | undefined;
  /** Set explicitly so resend cooldown checks use one clock. */
  createdAt: Date;
}

/** Backwards-compatible model interface alias. */
export type OtpVerification = OtpVerificationRecord;

const otpSchema = createSchema(
  {
    mobile: { type: String, required: true, match: /^\+[1-9]\d{7,14}$/ },
    purpose: enumField({ values: ['login'] as const }),
    appRole: enumField(UserRole),
    otpHash: { type: String, required: true, select: false, match: /^[0-9a-f]{64}$/ },
    expiresAt: { type: Date, required: true },
    attempts: countField({ default: 0 }),
    isUsed: { type: Boolean, required: true, default: false },
    usedAt: { type: Date },
  },
  { collection: 'otpVerifications' },
);

lockFields(otpSchema, ['mobile', 'purpose', 'appRole', 'otpHash', 'expiresAt']);

/** Mongoose model for one-time mobile verification codes (`otpVerifications`). */
export const OtpVerificationModel = defineModel<OtpVerificationRecord>(
  'OtpVerification',
  otpSchema,
);
