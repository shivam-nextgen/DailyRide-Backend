import { createHmac, randomBytes } from 'node:crypto';

/**
 * Refresh tokens are opaque 256-bit base64url strings (43 characters). MongoDB stores only an
 * HMAC-SHA256 digest keyed by `JWT_REFRESH_SECRET`.
 */
export const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Generates a cryptographically random 43-character opaque refresh token. */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Computes the HMAC-SHA256 hex digest stored for a refresh token. */
export function hashRefreshToken(secret: string, token: string): string {
  return createHmac('sha256', secret).update(token).digest('hex');
}
