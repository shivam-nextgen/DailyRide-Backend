import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { AppError } from '../../errors/app-error.js';
import { UserRole } from '../../types/enums.js';
import { isObjectIdString } from '../../types/ids.js';
import { systemClock, type Clock } from '../../utils/date.js';

/**
 * Access tokens: short-lived signed JWTs (HS256) for passengers and drivers.
 *
 * Claims: `sub` user id, `role`, `sid` session id (the refresh-token family), `jti`, `iat`, `exp`, `iss`, `aud`.
 * Only HS256 is accepted, so a token cannot choose a weaker algorithm (`none`) or be verified with a public key
 * as an HMAC secret. Admin tokens use another secret and audience (admin login task), so a user token can
 * never act as an admin token.
 *
 * The token carries no personal data. It cannot be revoked by itself, so a revoked session is also recorded in
 * a shared store and checked on every request (see session-revocations.ts).
 */
export const ACCESS_TOKEN_ISSUER = 'dailyride';
export const ACCESS_TOKEN_AUDIENCE = 'dailyride:user';

export interface AccessTokenClaims {
  userId: string;
  role: UserRole;
  sessionId: string;
}

export interface AccessTokenConfig {
  secret: string;
  ttlSeconds: number;
  clock?: Clock;
}

export interface AccessTokenService {
  sign(claims: AccessTokenClaims): Promise<{ token: string; expiresInSeconds: number }>;
  /** Throws AppError UNAUTHORIZED for anything that is not a valid, unexpired token of this service. */
  verify(token: string): Promise<AccessTokenClaims>;
}

const invalid = (): AppError => new AppError('UNAUTHORIZED', 'Invalid or expired access token');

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
