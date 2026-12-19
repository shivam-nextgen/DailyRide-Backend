import type { RequestHandler } from 'express';
import { getLogger } from '../config/logger.js';
import { AppError } from '../errors/app-error.js';
import { isPermission, type Permission } from '../modules/admin/permissions.js';
import type { UserRole } from '../types/enums.js';

/**
 * Authorization middleware. They read `req.auth`, which the authentication middleware sets.
 * Nothing sets it yet, so every guarded route currently answers 401: access is denied by default.
 *
 * 401 means "who are you?" (no principal). 403 means "known, but not allowed".
 * The 403 message never says which permission was missing.
 */

const DENIED = 'You do not have permission to perform this action';

function deny(req: Parameters<RequestHandler>[0], required: readonly string[]): AppError {
  getLogger().warn(
    {
      actorKind: req.auth?.kind,
      actorId: req.auth?.kind === 'admin' ? req.auth.adminId : req.auth?.userId,
      required,
      method: req.method,
      path: req.path,
    },
    'Authorization denied',
  );
  return new AppError('FORBIDDEN', DENIED);
}

/** Any authenticated caller: passenger, driver or admin. */
export const requireAuthenticated: RequestHandler = (req, _res, next) => {
  next(req.auth ? undefined : new AppError('UNAUTHORIZED', 'Authentication required'));
};

/** Passenger or driver endpoints. Admins are rejected, and so is the other app's role. */
export function requireUserRole(...roles: readonly UserRole[]): RequestHandler {
  if (roles.length === 0) throw new Error('requireUserRole needs at least one role');
  return (req, _res, next) => {
    const { auth } = req;
    if (!auth) return next(new AppError('UNAUTHORIZED', 'Authentication required'));
    if (auth.kind !== 'user' || !roles.includes(auth.role)) return next(deny(req, roles));
    next();
  };
}

function assertKnown(
  permissions: readonly string[],
  guard: string,
): asserts permissions is Permission[] {
  if (permissions.length === 0) throw new Error(`${guard} needs at least one permission`);
  const unknown = permissions.filter((permission) => !isPermission(permission));
  if (unknown.length > 0) throw new Error(`${guard}: unknown permission ${unknown.join(', ')}`);
}

/** Admin endpoints that need EVERY listed permission. */
export function requirePermission(...permissions: readonly Permission[]): RequestHandler {
  assertKnown(permissions, 'requirePermission'); // a typo fails at startup, not silently at runtime
  return (req, _res, next) => {
    const { auth } = req;
    if (!auth) return next(new AppError('UNAUTHORIZED', 'Authentication required'));
    if (auth.kind !== 'admin' || !permissions.every((p) => auth.permissions.has(p))) {
      return next(deny(req, permissions));
    }
    next();
  };
}

/** Admin endpoints that need AT LEAST ONE of the listed permissions. */
export function requireAnyPermission(...permissions: readonly Permission[]): RequestHandler {
  assertKnown(permissions, 'requireAnyPermission');
  return (req, _res, next) => {
    const { auth } = req;
    if (!auth) return next(new AppError('UNAUTHORIZED', 'Authentication required'));
    if (auth.kind !== 'admin' || !permissions.some((p) => auth.permissions.has(p))) {
      return next(deny(req, permissions));
    }
    next();
  };
}
