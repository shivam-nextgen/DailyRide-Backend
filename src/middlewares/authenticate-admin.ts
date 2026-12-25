import type { RequestHandler } from 'express';
import { AppError } from '../errors/app-error.js';
import type { AdminTokenService } from '../modules/admin/admin-token.js';
import { loadAdminAccess } from '../modules/admin/rbac.service.js';
import { extractBearerToken } from '@/utils/auth-header.js';

export interface AuthenticateAdminOptions {
  /**
   * Lets an admin who still has the password they were given through. Only the change-password endpoint sets this.
   * Every other admin endpoint refuses such an admin, so nothing can be done before the password is replaced.
   */
  allowPasswordChangePending?: boolean;
}

/**
 * Authentication for admin endpoints. Reads `Authorization: Bearer <admin token>`, checks the signature and
 * expiry, then loads the admin and their permissions from the database. That makes a deactivated admin, a
 * removed permission and a changed role effective on the very next request.
 *
 * Every failure to identify the caller is 401 with the same message. A token made before the admin last changed
 * their password is refused, so changing the password ends the sessions that were opened with the old one.
 * Mount `actorContext` after it so audit entries name the admin.
 */
export function createAuthenticateAdmin(
  deps: { tokens: AdminTokenService },
  options: AuthenticateAdminOptions = {},
): RequestHandler {
  return async (req, _res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) throw new AppError('UNAUTHORIZED', 'Authentication required');
      const { adminId, issuedAtSeconds, tokenVersion } = await deps.tokens.verify(token);

      const access = await loadAdminAccess(adminId);
      if (!access) throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');
      if (
        tokenVersion !== access.tokenVersion ||
        (access.passwordChangedAt &&
          issuedAtSeconds < Math.floor(access.passwordChangedAt.getTime() / 1000))
      ) {
        throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');
      }
      if (access.mustChangePassword && !options.allowPasswordChangePending) {
        throw new AppError('FORBIDDEN', 'Change your password before you continue.', {
          errors: [{ code: 'PASSWORD_CHANGE_REQUIRED' }],
        });
      }
      req.auth = access.principal;
      next();
    } catch (error) {
      next(error);
    }
  };
}
