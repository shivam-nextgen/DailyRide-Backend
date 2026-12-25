import { findOrCreateUserForLogin } from '@/modules/users/index.js';
import type { AuthService, LoginService, SessionService } from '../interfaces/auth.interface.js';

/** Creates the sign-in, token refresh, and sign-out orchestration service. */
export function createLoginService(deps: {
  otp: AuthService;
  sessions: SessionService;
}): LoginService {
  const { otp, sessions } = deps;
  return {
    async login({ mobile, otp: code, appRole, device }) {
      // Verify the OTP first so invalid guesses reveal nothing about account existence.
      await otp.verifyOtp({ mobile, appRole, otp: code });
      const { user, created } = await findOrCreateUserForLogin({ mobile, role: appRole });
      const tokens = await sessions.start({ userId: user.id, role: appRole }, device);
      return { tokens, user, isNewUser: created, profileComplete: user.name !== null };
    },

    refresh(refreshToken) {
      return sessions.refresh(refreshToken);
    },

    async logout({ userId, sessionId }) {
      await sessions.revokeSession(userId, sessionId, 'logout');
    },
  };
}
