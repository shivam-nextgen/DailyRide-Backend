import { Router, type RequestHandler } from 'express';
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../services/rate-limiter.js';
import { successBody } from '../../utils/response.js';
import {
  refreshTokenBodySchema,
  sendOtpBodySchema,
  verifyOtpBodySchema,
  type RefreshTokenBody,
  type SendOtpBody,
  type VerifyOtpBody,
} from './auth.validation.js';
import type { AuthService } from './auth.service.js';
import type { LoginService } from './login.service.js';

export interface AuthRouterDependencies {
  /** One-time codes. */
  service: AuthService;
  /** Sign-in, refresh and sign-out. */
  login: LoginService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
  limiter: RateLimiter;
  /** Requests per minute per IP, separately for sending and for verifying codes. */
  ipLimitPerMinute: number;
  /** Requests per minute per IP for refreshing tokens. Higher, because many phones can share one IP. */
  refreshIpLimitPerMinute: number;
}

/**
 * Authentication endpoints. Routes only wire middleware and call the services. The rules live in the
 * services, so they are the same for any other entry point.
 *
 * Sending and verifying codes are limited per IP before anything else runs. Sending is also limited per mobile
 * number (hourly) and by a resend cooldown, and verifying by an attempt count per code. See auth.service.ts.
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
  const perIp = (name: string, limit: number) =>
    createRouteLimit(limiter, { name, limit, windowSeconds: 60 });

  router.post(
    '/auth/send-otp',
    perIp('auth-send-ip', ipLimitPerMinute),
    validate({ body: sendOtpBodySchema }),
    async (req, res) => {
      const { mobile, app_role: appRole } = req.body as SendOtpBody;
      const result = await service.requestOtp({ mobile, appRole });
      res.status(200).json(successBody(result, 'Verification code sent'));
    },
  );

  router.post(
    '/auth/verify-otp',
    perIp('auth-verify-ip', ipLimitPerMinute),
    validate({ body: verifyOtpBodySchema }),
    async (req, res) => {
      const body = req.body as VerifyOtpBody;
      const result = await login.login({
        mobile: body.mobile,
        otp: body.otp,
        appRole: body.app_role,
        device: {
          deviceId: body.device_id,
          fcmToken: body.fcm_token,
          platform: body.platform,
          appVersion: body.app_version,
        },
      });
      res.status(200).json(
        successBody(
          {
            ...result.tokens,
            isNewUser: result.isNewUser,
            profileComplete: result.profileComplete,
            user: result.user,
          },
          'Signed in',
        ),
      );
    },
  );

  router.post(
    '/auth/refresh-token',
    perIp('auth-refresh-ip', refreshIpLimitPerMinute),
    validate({ body: refreshTokenBodySchema }),
    async (req, res) => {
      const { refresh_token: refreshToken } = req.body as RefreshTokenBody;
      const tokens = await login.refresh(refreshToken);
      res.status(200).json(successBody(tokens, 'Token refreshed'));
    },
  );

  router.post('/auth/logout', authenticate, async (req, res) => {
    // `authenticate` guarantees a user principal.
    const auth = req.auth;
    if (auth?.kind === 'user') {
      await login.logout({ userId: auth.userId, sessionId: auth.sessionId });
    }
    res.status(200).json(successBody({}, 'Signed out'));
  });

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database or SMS gateway. Never serves requests. */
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
