import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/** Length of numeric login OTP codes. */
export const OTP_LENGTH = 6;

/** Context binding so an OTP digest for one phone/role/record cannot validate another. */
export interface OtpBinding {
  mobile: string;
  purpose: string;
  appRole: string;
  recordId: string;
}

/** Generates a CSPRNG zero-padded 6-digit login code. */
export function generateOtp(): string {
  return randomInt(0, 10 ** OTP_LENGTH)
    .toString()
    .padStart(OTP_LENGTH, '0');
}

/** Computes a server-secret HMAC-SHA256 hex digest bound to `binding`. */
export function hashOtp(secret: string, otp: string, binding: OtpBinding): string {
  const { mobile, purpose, appRole, recordId } = binding;
  return createHmac('sha256', secret)
    .update([otp, mobile, purpose, appRole, recordId].join('\n'))
    .digest('hex');
}

/** Constant-time comparison of a submitted OTP code against the stored HMAC-SHA256 digest. */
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
