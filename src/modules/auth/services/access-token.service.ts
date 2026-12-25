import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { AppError } from '@/errors/app-error.js';
import { UserRole } from '@/types/enums.js';
import { isObjectIdString } from '@/types/ids.js';
import { systemClock } from '@/utils/date.js';
import type { AccessTokenConfig, AccessTokenService } from '../interfaces/auth.interface.js';

/** Issuer claim required on all passenger/driver access JWTs. */
export const ACCESS_TOKEN_ISSUER = 'dailyride';
/** Audience claim separating user tokens from admin tokens. */
export const ACCESS_TOKEN_AUDIENCE = 'dailyride:user';

const invalid = (): AppError => new AppError('UNAUTHORIZED', 'Invalid or expired access token');

/** Creates the HS256 JWT signing and verification service for passenger/driver access tokens. */
export function createAccessTokenService(config: AccessTokenConfig): AccessTokenService {
  const key = new TextEncoder().encode(config.secret);
  const clock = config.clock ?? systemClock;
  return {
    async sign({ userId, role, sessionId }) {
      const issuedAt = Math.floor(clock.now().getTime() / 1000);
      const token = await new SignJWT({ role, sid: sessionId })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(userId)
        .setIssuer(ACCESS_TOKEN_ISSUER)
        .setAudience(ACCESS_TOKEN_AUDIENCE)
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
          issuer: ACCESS_TOKEN_ISSUER,
          audience: ACCESS_TOKEN_AUDIENCE,
          currentDate: clock.now(),
          requiredClaims: ['sub', 'exp', 'iat', 'jti'],
        });
        const { sub, role, sid } = payload as { sub?: unknown; role?: unknown; sid?: unknown };
        if (
          !isObjectIdString(sub) ||
          !isObjectIdString(sid) ||
          typeof role !== 'string' ||
          !UserRole.values.includes(role as UserRole)
        ) {
          throw invalid();
        }
        return { userId: sub.toLowerCase(), role: role as UserRole, sessionId: sid.toLowerCase() };
      } catch (error) {
        throw error instanceof AppError ? error : invalid();
      }
    },
  };
}
