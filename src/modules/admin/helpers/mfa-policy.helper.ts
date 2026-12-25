import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@/errors/app-error.js';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Decodes a Base32 RFC 4648 TOTP secret string into raw key bytes. */
export function decodeBase32(secret: string): Buffer {
  const cleaned = secret.toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
    throw new RangeError('Invalid base32 TOTP secret');
  }
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** Generates a 6-digit RFC 6238 TOTP code for a given time step counter (used by tests & verification). */
export function generateTotpCode(secretBase32: string, unixSeconds: number): string {
  const key = decodeBase32(secretBase32);
  const counter = BigInt(Math.floor(unixSeconds / TOTP_PERIOD_SECONDS));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const hmac = createHmac('sha1', key).update(counterBuf).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);

  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/**
 * Verifies a 6-digit TOTP code across `[-window, +window]` 30-second steps using
 * constant-time comparison to prevent timing side channels.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  unixSeconds: number,
  window = 1,
): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const provided = Buffer.from(code, 'utf8');
  let matched = false;

  for (let drift = -window; drift <= window; drift += 1) {
    const candidate = Buffer.from(
      generateTotpCode(secretBase32, unixSeconds + drift * TOTP_PERIOD_SECONDS),
      'utf8',
    );
    if (candidate.length === provided.length && timingSafeEqual(candidate, provided)) {
      matched = true;
    }
  }
  return matched;
}

/** Returns true when admin MFA enforcement is required for the deployment environment. */
export function isAdminMfaRequired(nodeEnv: 'development' | 'test' | 'production'): boolean {
  return nodeEnv === 'production';
}

/**
 * Policy gate requiring MFA for every admin in production.
 * Throws `403 FORBIDDEN` when an admin lacks verified MFA enrollment in an enforcing environment.
 */
export function assertAdminMfaSatisfied(input: {
  nodeEnv: 'development' | 'test' | 'production';
  mfaEnabled: boolean;
  mfaVerifiedInSession: boolean;
}): void {
  if (!isAdminMfaRequired(input.nodeEnv)) return;
  if (!input.mfaEnabled || !input.mfaVerifiedInSession) {
    throw new AppError('FORBIDDEN', 'Admin MFA verification is required in production');
  }
}
