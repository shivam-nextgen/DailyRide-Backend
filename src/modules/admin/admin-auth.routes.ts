import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../services/rate-limiter.js';
import { successBody } from '../../utils/response.js';
import { PASSWORD_MAX_LENGTH } from './password.js';
import type { AdminAuthService } from './admin-auth.service.js';

export interface AdminAuthRouterDependencies {
  service: AdminAuthService;
  /** Admin authentication that also lets through an admin who still has to change the password. */
  authenticateAllowingPasswordChange: RequestHandler;
  limiter: RateLimiter;
  /** Sign-in requests per minute per IP. */
  ipLimitPerMinute: number;
}

const loginBodySchema = z
  .object({
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

const changePasswordBodySchema = z
  .object({
    current_password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
    // Strength is checked by the service so every problem is listed. This only bounds the work.
    new_password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  })
  .strict();

type LoginBody = z.output<typeof loginBodySchema>;
type ChangePasswordBody = z.output<typeof changePasswordBodySchema>;

/** Sign-in and password change of admins. Routes only wire middleware and call the service. */
export function createAdminAuthRouter({
  service,
  authenticateAllowingPasswordChange,
  limiter,
  ipLimitPerMinute,
}: AdminAuthRouterDependencies): Router {
  const router = Router();

  router.post(
    '/admin/auth/login',
    createRouteLimit(limiter, {
      name: 'admin-login-ip',
      limit: ipLimitPerMinute,
      windowSeconds: 60,
    }),
    validate({ body: loginBodySchema }),
    async (req, res) => {
      const body = req.body as LoginBody;
      const result = await service.login({
        email: body.email,
        password: body.password,
        ip: req.ip,
      });
      res.status(200).json(successBody(result, 'Signed in'));
    },
  );

  router.post(
    '/admin/auth/change-password',
    authenticateAllowingPasswordChange,
    validate({ body: changePasswordBodySchema }),
    async (req, res) => {
      const { auth } = req;
      if (auth?.kind !== 'admin') throw new AppError('UNAUTHORIZED', 'Authentication required');
      const body = req.body as ChangePasswordBody;
      const result = await service.changePassword({
        adminId: auth.adminId,
        currentPassword: body.current_password,
        newPassword: body.new_password,
        ip: req.ip,
      });
      res.status(200).json(successBody(result, 'Password changed'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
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
