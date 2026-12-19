import { Router } from 'express';
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../services/rate-limiter.js';
import { successBody } from '../../utils/response.js';
import {
  sendOtpBodySchema,
  verifyOtpBodySchema,
  type SendOtpBody,
  type VerifyOtpBody,
} from './auth.validation.js';
import type { AuthService } from './auth.service.js';

export interface AuthRouterDependencies {
  service: AuthService;
  limiter: RateLimiter;
  /** Requests per minute per IP, separately for sending and for verifying codes. */
  ipLimitPerMinute: number;
}

/**
 * Authentication endpoints. Routes only wire middleware and call the service. The rules live in the
 * service, so they are the same for any other entry point.
 *
 * Both endpoints are limited per IP before anything else runs. Sending is also limited per mobile number
 * (hourly) and by a resend cooldown, and verifying by an attempt count per code. See auth.service.ts.
 */
export function createAuthRouter({
  service,
  limiter,
  ipLimitPerMinute,
}: AuthRouterDependencies): Router {
  const router = Router();
  const perIp = (name: string) =>
    createRouteLimit(limiter, { name, limit: ipLimitPerMinute, windowSeconds: 60 });

  router.post(
    '/auth/send-otp',
    perIp('auth-send-ip'),
    validate({ body: sendOtpBodySchema }),
    async (req, res) => {
      const { mobile, app_role: appRole } = req.body as SendOtpBody;
      const result = await service.requestOtp({ mobile, appRole });
      res.status(200).json(successBody(result, 'Verification code sent'));
    },
  );

  router.post(
    '/auth/verify-otp',
    perIp('auth-verify-ip'),
    validate({ body: verifyOtpBodySchema }),
    async (req, res) => {
      const { mobile, otp, app_role: appRole } = req.body as VerifyOtpBody;
      await service.verifyOtp({ mobile, otp, appRole });
      // Until sessions exist (task C03) a successful check only confirms the code.
      res.status(200).json(successBody({ verified: true }, 'Code verified'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database or SMS gateway. Never serves requests. */
export function inertAuthDependencies(): AuthRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert auth dependencies cannot handle requests');
  };
  return {
    service: { requestOtp: unavailable, verifyOtp: unavailable },
    limiter: new InMemoryRateLimiter(),
    ipLimitPerMinute: 1,
  };
}
