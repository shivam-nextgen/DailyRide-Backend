import { Router, type RequestHandler } from 'express';
import { createRouteLimit } from '@/middlewares/rate-limit.js';
import { validateBody } from '@/middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '@/services/rate-limiter.js';
import { createAdminAuthController } from '../controllers/admin-auth.controller.js';
import type { AdminAuthService } from '../interfaces/admin-auth.interface.js';
import {
  adminChangePasswordBodySchema,
  adminLoginBodySchema,
} from '../validations/admin-auth.validation.js';

export interface AdminAuthRouterDependencies {
  service: AdminAuthService;
  /** Admin authentication that also lets through an admin who still has to change the password. */
  authenticateAllowingPasswordChange: RequestHandler;
  limiter: RateLimiter;
  /** Sign-in requests per minute per IP. */
  ipLimitPerMinute: number;
}

/** Sign-in and password change routes for admins. Only wires middleware and controller methods. */
export function createAdminAuthRouter({
  service,
  authenticateAllowingPasswordChange,
  limiter,
  ipLimitPerMinute,
}: AdminAuthRouterDependencies): Router {
  const router = Router();
  const controller = createAdminAuthController(service);

  router.post(
    '/admin/auth/login',
    createRouteLimit(limiter, {
      name: 'admin-login-ip',
      limit: ipLimitPerMinute,
      windowSeconds: 60,
    }),
    validateBody(adminLoginBodySchema),
    controller.login,
  );

  router.post(
    '/admin/auth/change-password',
    authenticateAllowingPasswordChange,
    validateBody(adminChangePasswordBodySchema),
    controller.changePassword,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
export function inertAdminAuthDependencies(): AdminAuthRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert admin auth dependencies cannot handle requests');
  };
  return {
    service: { login: unavailable, changePassword: unavailable },
    authenticateAllowingPasswordChange: (_req, _res, next) => {
      next(new Error('Inert admin auth dependencies cannot handle requests'));
    },
    limiter: new InMemoryRateLimiter(),
    ipLimitPerMinute: 1,
  };
}
