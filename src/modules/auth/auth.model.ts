import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
} from '../../database/schema-conventions.js';
import { UserRole } from '../../types/enums.js';

export interface OtpVerification {
  /** E.164, for example +919876543210. */
  mobile: string;
  purpose: 'login';
  appRole: UserRole;
  /** HMAC of the code, never the code itself. Excluded from queries unless asked for. */
  otpHash: string;
  expiresAt: Date;
  /** Wrong or right guesses made against this code so far. */
  attempts: number;
  /** True once the code was used, replaced by a newer one, expired or locked after too many guesses. */
  isUsed: boolean;
  usedAt?: Date | undefined;
  /** Set by the timestamps option. The service sets it explicitly so the resend cooldown uses one clock. */
  createdAt: Date;
}

/**
 * At most one unused code exists per (mobile, purpose, role), enforced by a unique partial index. Records
 * are removed by MongoDB's TTL index shortly after `expiresAt`, so this collection stays small. The
 * business checks never rely on the TTL: expiry is verified on every use.
 */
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

// Who the code belongs to, what it is and when it expires never change. Only attempts and usage do.
lockFields(otpSchema, ['mobile', 'purpose', 'appRole', 'otpHash', 'expiresAt']);

export const OtpVerificationModel = defineModel<OtpVerification>('OtpVerification', otpSchema);
