import { createHmac, randomBytes } from 'node:crypto';

/**
 * Refresh tokens are opaque random strings, not JWTs: 32 random bytes (256 bits) as base64url, 43 characters.
 * They carry no data, so nothing can be learned or forged from them. The database stores only an
 * HMAC-SHA256 of the token keyed with JWT_REFRESH_SECRET, so a copy of the database is not enough to use
 * a token. (Changing JWT_REFRESH_SECRET therefore signs everybody out.)
 */
export const REFRESH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshToken(secret: string, token: string): string {
  return createHmac('sha256', secret).update(token).digest('hex');
}
