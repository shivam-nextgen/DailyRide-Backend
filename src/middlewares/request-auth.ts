import type { Request } from 'express';
import { AppError } from '@/errors/app-error.js';
import type { AdminPrincipal, UserPrincipal } from '@/types/auth.js';
import type { AdminId, UserId } from '@/types/ids.js';

export { BEARER_TOKEN_PATTERN, extractBearerToken } from '@/utils/auth-header.js';

/**
 * Returns the authenticated passenger/driver principal from `req.auth`.
 * Throws `401 UNAUTHORIZED` if missing or not a user token.
 */
export function getAuthenticatedUser(req: Pick<Request, 'auth'>): UserPrincipal {
  if (req.auth?.kind !== 'user') {
    throw new AppError('UNAUTHORIZED', 'Authentication required');
  }
  return req.auth;
}

/** Returns the authenticated passenger/driver `UserId` from `req.auth`. */
export function getAuthenticatedUserId(req: Pick<Request, 'auth'>): UserId {
  return getAuthenticatedUser(req).userId;
}

/**
 * Returns the authenticated admin principal from `req.auth`.
 * Throws `401 UNAUTHORIZED` if missing or not an admin token.
 */
export function getAuthenticatedAdmin(req: Pick<Request, 'auth'>): AdminPrincipal {
  if (req.auth?.kind !== 'admin') {
    throw new AppError('UNAUTHORIZED', 'Authentication required');
  }
  return req.auth;
}

/**
 * Returns the authenticated `AdminId` from `req.auth`.
 * Throws `401 UNAUTHORIZED` if missing or not an admin token.
 */
export function getAuthenticatedAdminId(req: Pick<Request, 'auth'>): AdminId {
  return getAuthenticatedAdmin(req).adminId;
}
