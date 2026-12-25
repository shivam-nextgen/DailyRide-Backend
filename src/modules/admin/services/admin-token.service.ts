import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { AppError } from '@/errors/app-error.js';
import { isObjectIdString } from '@/types/ids.js';
import { systemClock, type Clock } from '@/utils/date.js';
import type { AdminTokenService } from '../interfaces/admin-auth.interface.js';

export const ADMIN_TOKEN_ISSUER = 'dailyride';
export const ADMIN_TOKEN_AUDIENCE = 'dailyride:admin';

const invalid = (): AppError => new AppError('UNAUTHORIZED', 'Invalid or expired access token');

/** Creates the HS256 admin JWT signing and verification service. */
export function createAdminTokenService(config: {
  secret: string;
  ttlSeconds: number;
  clock?: Clock;
}): AdminTokenService {
  const key = new TextEncoder().encode(config.secret);
  const clock = config.clock ?? systemClock;
  return {
    async sign(adminId, tokenVersion = 0) {
      if (!Number.isSafeInteger(tokenVersion) || tokenVersion < 0) {
        throw new RangeError('tokenVersion must be a non-negative integer');
      }
      const issuedAt = Math.floor(clock.now().getTime() / 1000);
      const token = await new SignJWT({ tv: tokenVersion })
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
          requiredClaims: ['sub', 'exp', 'iat', 'jti', 'tv'],
        });
        if (
          !isObjectIdString(payload.sub) ||
          typeof payload.iat !== 'number' ||
          typeof payload['tv'] !== 'number' ||
          !Number.isSafeInteger(payload['tv']) ||
          payload['tv'] < 0
        ) {
          throw invalid();
        }
        return {
          adminId: payload.sub.toLowerCase(),
          issuedAtSeconds: payload.iat,
          tokenVersion: payload['tv'],
        };
      } catch (error) {
        throw error instanceof AppError ? error : invalid();
      }
    },
  };
}
