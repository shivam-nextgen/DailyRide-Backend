import { Router } from 'express';
import { createRouteLimit, validate } from '@/middlewares/index.js';
import { InMemoryRateLimiter } from '@/services/rate-limiter.js';
import { createAuthController } from '../controllers/auth.controller.js';
import type { AuthRouterDependencies } from '../interfaces/auth.interface.js';
import {
  refreshTokenBodySchema,
  sendOtpBodySchema,
  verifyOtpBodySchema,
} from '../validations/auth.validation.js';

/**
 * Flat Express router for authentication endpoints (send OTP, verify OTP, refresh token, logout).
 * IP rate limiting runs before body validation and OTP verification.
 */
export function createAuthRouter({
  service,
  login,
  authenticate,
  limiter,
  ipLimitPerMinute,
  refreshIpLimitPerMinute,
}: AuthRouterDependencies): Router {
  const router = Router();
  const controller = createAuthController({ service, login });
  const perIp = (name: string, limit: number) =>
    createRouteLimit(limiter, { name, limit, windowSeconds: 60 });

  router.post(
    '/auth/send-otp',
    perIp('auth-send-ip', ipLimitPerMinute),
    validate({ body: sendOtpBodySchema }),
    controller.sendOtp,
  );

  router.post(
    '/auth/verify-otp',
    perIp('auth-verify-ip', ipLimitPerMinute),
    validate({ body: verifyOtpBodySchema }),
    controller.verifyOtp,
  );

  router.post(
    '/auth/refresh-token',
    perIp('auth-refresh-ip', refreshIpLimitPerMinute),
    validate({ body: refreshTokenBodySchema }),
    controller.refreshToken,
  );

  router.post('/auth/logout', authenticate, controller.logout);

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database or SMS gateway. */
export function inertAuthDependencies(): AuthRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert auth dependencies cannot handle requests');
  };
  return {
    service: { requestOtp: unavailable, verifyOtp: unavailable },
    login: { login: unavailable, refresh: unavailable, logout: unavailable },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert auth dependencies cannot handle requests'));
    },
    limiter: new InMemoryRateLimiter(),
    ipLimitPerMinute: 1,
    refreshIpLimitPerMinute: 1,
  };
}
