import type { RequestHandler } from 'express';
import { successBody } from '@/utils/response.js';
import type { AuthRouterDependencies } from '../interfaces/auth.interface.js';
import type {
  RefreshTokenBody,
  SendOtpBody,
  VerifyOtpBody,
} from '../validations/auth.validation.js';

/** HTTP controller adapters for OTP issuance, verification, token refresh, and logout. */
export interface AuthController {
  sendOtp: RequestHandler;
  verifyOtp: RequestHandler;
  refreshToken: RequestHandler;
  logout: RequestHandler;
}

/** Creates the HTTP controller adapter delegating auth requests to `AuthService` and `LoginService`. */
export function createAuthController({
  service,
  login,
}: Pick<AuthRouterDependencies, 'service' | 'login'>): AuthController {
  return {
    async sendOtp(req, res) {
      const { mobile, app_role: appRole } = req.body as SendOtpBody;
      const result = await service.requestOtp({ mobile, appRole });
      res.status(200).json(successBody(result, 'Verification code sent'));
    },

    async verifyOtp(req, res) {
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

    async refreshToken(req, res) {
      const { refresh_token: refreshToken } = req.body as RefreshTokenBody;
      const tokens = await login.refresh(refreshToken);
      res.status(200).json(successBody(tokens, 'Token refreshed'));
    },

    async logout(req, res) {
      const auth = req.auth;
      if (auth?.kind === 'user') {
        await login.logout({ userId: auth.userId, sessionId: auth.sessionId });
      }
      res.status(200).json(successBody({}, 'Signed out'));
    },
  };
}
