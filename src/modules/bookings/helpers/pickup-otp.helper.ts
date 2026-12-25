import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

/** Length of numeric pickup verification OTP. */
export const PICKUP_OTP_DIGITS = 6;
/** Maximum failed pickup OTP attempts before locking the booking OTP. */
export const PICKUP_OTP_MAX_ATTEMPTS = 5;
/** Minimum cooldown in seconds before a passenger may rotate/re-issue a pickup OTP. */
export const PICKUP_OTP_ROTATE_COOLDOWN_SECONDS = 30;

/** Matches a valid 6-digit numeric OTP string. */
export const PICKUP_OTP_PATTERN = /^\d{6}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

/** Generates a CSPRNG 6-digit pickup verification code. */
export function generatePickupOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(PICKUP_OTP_DIGITS, '0');
}

/**
 * Computes an HMAC-SHA256 digest bound strictly to `bookingId` and `passengerId` so an OTP
 * from one booking can never be used to verify a different booking.
 */
export function hashPickupOtp(
  bookingId: string,
  passengerId: string,
  otp: string,
  secret: string,
): string {
  return createHmac('sha256', secret)
    .update(`pickup_otp:${bookingId}:${passengerId}:${otp}`)
    .digest('hex');
}

/** Constant-time verification check against a stored booking-bound HMAC-SHA256 hex digest. */
export function verifyPickupOtpHash(
  bookingId: string,
  passengerId: string,
  otp: string,
  expectedHash: string,
  secret: string,
): boolean {
  if (!secret || !PICKUP_OTP_PATTERN.test(otp) || !HEX_SHA256.test(expectedHash)) return false;
  const computed = hashPickupOtp(bookingId, passengerId, otp, secret);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
