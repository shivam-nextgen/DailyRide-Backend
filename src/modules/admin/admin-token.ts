import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { AppError } from '../../errors/app-error.js';
import { isObjectIdString } from '../../types/ids.js';
import { systemClock, type Clock } from '../../utils/date.js';

/**
 * Access tokens of admins: signed JWTs (HS256) with their own secret (ADMIN_JWT_SECRET) and their own audience.
 * A passenger or driver token cannot be used as an admin token or the other way round: the secret and the
 * audience both differ. Admins have no refresh token. When the token ends they sign in again, which keeps an
 * admin session short and simple.
 *
 * The token holds only the admin's id. Permissions are read from the database on every request, so removing
 * a permission or deactivating an admin takes effect at once.
 */
export const ADMIN_TOKEN_ISSUER = 'dailyride';
export const ADMIN_TOKEN_AUDIENCE = 'dailyride:admin';

export interface AdminTokenService {
  sign(adminId: string): Promise<{ token: string; expiresInSeconds: number }>;
  /** Throws AppError UNAUTHORIZED for anything that is not a valid, unexpired admin token. */
  verify(token: string): Promise<{ adminId: string; issuedAtSeconds: number }>;
}

const invalid = (): AppError => new AppError('UNAUTHORIZED', 'Invalid or expired access token');

export function createAdminTokenService(config: {
  secret: string;
  ttlSeconds: number;
  clock?: Clock;
}): AdminTokenService {
  const key = new TextEncoder().encode(config.secret);
  const clock = config.clock ?? systemClock;
  return {
    async sign(adminId) {
      const issuedAt = Math.floor(clock.now().getTime() / 1000);
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(adminId)
        .setIssuer(ADMIN_TOKEN_ISSUER)
        .setAudience(ADMIN_TOKEN_AUDIENCE)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + config.ttlSeconds)
        .setJti(randomUUID())
        .sign(key);
      return { token, expiresInSeconds: config.ttlSeconds };
    },

    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ['HS256'],
          issuer: ADMIN_TOKEN_ISSUER,
          audience: ADMIN_TOKEN_AUDIENCE,
          currentDate: clock.now(),
          requiredClaims: ['sub', 'exp', 'iat', 'jti'],
        });
        if (!isObjectIdString(payload.sub) || typeof payload.iat !== 'number') throw invalid();
        return { adminId: payload.sub.toLowerCase(), issuedAtSeconds: payload.iat };
      } catch (error) {
        throw error instanceof AppError ? error : invalid();
      }
    },
  };
}
