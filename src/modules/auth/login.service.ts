import type { UserRole } from '../../types/enums.js';
import { findOrCreateUserForLogin, type UserSummary } from '../users/user.service.js';
import type { AuthService } from './auth.service.js';
import type { DeviceInfo, SessionService, SessionTokens } from './session.service.js';

/**
 * Sign-in, token refresh and sign-out. Combines the pieces: the OTP check (auth.service.ts), the account
 * (users module) and the session (session.service.ts).
 */
export interface LoginResult {
  tokens: SessionTokens;
  user: UserSummary;
  /** True when this sign-in created the account. */
  isNewUser: boolean;
  /** False until the person has filled in their profile. The app uses it to show the profile screen. */
  profileComplete: boolean;
}

export interface LoginService {
  login(input: {
    mobile: string;
    otp: string;
    appRole: UserRole;
    device: DeviceInfo;
  }): Promise<LoginResult>;
  refresh(refreshToken: string): Promise<SessionTokens>;
  logout(input: { userId: string; sessionId: string }): Promise<void>;
}

export function createLoginService(deps: {
  otp: AuthService;
  sessions: SessionService;
}): LoginService {
  const { otp, sessions } = deps;
  return {
    async login({ mobile, otp: code, appRole, device }) {
      // The code is checked first, so a wrong code reveals nothing about whether an account exists.
      await otp.verifyOtp({ mobile, appRole, otp: code });
      const { user, created } = await findOrCreateUserForLogin({ mobile, role: appRole });
      const tokens = await sessions.start({ userId: user.id, role: user.role }, device);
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
