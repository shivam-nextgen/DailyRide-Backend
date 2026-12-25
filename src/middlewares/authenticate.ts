import type { RequestHandler } from 'express';
import { getLogger } from '../config/logger.js';
import { AppError } from '../errors/app-error.js';
import type { AccessTokenService } from '../modules/auth/access-token.js';
import type { SessionRevocations } from '../modules/auth/session-revocations.js';
import { extractBearerToken } from '@/utils/auth-header.js';
import { asId } from '@/types/ids.js';

/**
 * Authentication for passenger and driver endpoints. Reads `Authorization: Bearer <access token>`, checks the
 * signature and expiry, and checks that the session was not ended (logout, replayed refresh token, blocked
 * account). On success it sets `req.auth`. Authorization middleware (authorize.ts) uses it.
 *
 * Every failure is 401 with the same message, so the response does not tell an attacker what was wrong.
 * If the revocation store is unavailable the request is refused (503) instead of being let through: a
 * revoked session must never be accepted because a dependency is down.
 */
export function createAuthenticate(deps: {
  accessTokens: AccessTokenService;
  revocations: SessionRevocations;
}): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) throw new AppError('UNAUTHORIZED', 'Authentication required');
      const claims = await deps.accessTokens.verify(token);

      let revoked: boolean;
      try {
        revoked = await deps.revocations.isRevoked(claims.sessionId);
      } catch (error) {
        getLogger().warn({ err: error }, 'Session revocation store unavailable, refusing request');
        throw new AppError(
          'SERVICE_UNAVAILABLE',
          'Service temporarily unavailable. Please try again shortly.',
          { retryAfterSeconds: 5 },
        );
      }
      if (revoked) throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');

      req.auth = {
        kind: 'user',
        userId: asId<'User'>(claims.userId),
        role: claims.role,
        sessionId: claims.sessionId,
      };
      next();
    } catch (error) {
      next(error);
    }
  };
}
