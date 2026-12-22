import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * One-time code generation and hashing.
 *
 * A 6-digit code has only a million possible values, so an unkeyed hash (plain SHA-256) of a stolen code
 * could be reversed in milliseconds. The code is therefore hashed with HMAC-SHA256 using a server secret that
 * is not stored in the database, and the hash is bound to the specific record. A leaked database alone
 * reveals nothing about valid codes.
 */

export const OTP_LENGTH = 6;

/** A cryptographically random code, zero-padded: 000000 to 999999. */
export function generateOtp(): string {
  return randomInt(0, 10 ** OTP_LENGTH)
    .toString()
    .padStart(OTP_LENGTH, '0');
}

/** What a code is bound to. The same digits hash differently for another number, role or record. */
export interface OtpBinding {
  mobile: string;
  purpose: string;
  appRole: string;
  recordId: string;
}

export function hashOtp(secret: string, otp: string, binding: OtpBinding): string {
  const { mobile, purpose, appRole, recordId } = binding;
  return createHmac('sha256', secret)
    .update([otp, mobile, purpose, appRole, recordId].join('\n'))
    .digest('hex');
}

/** Constant-time comparison of a submitted code with the stored hash. */
export function otpMatches(
  secret: string,
  otp: string,
  binding: OtpBinding,
  storedHash: string,
): boolean {
  const expected = Buffer.from(hashOtp(secret, otp, binding), 'hex');
  const stored = Buffer.from(storedHash, 'hex');
  return expected.length === stored.length && timingSafeEqual(expected, stored);
}
