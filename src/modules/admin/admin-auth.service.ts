import { createHash } from 'node:crypto';
import { getLogger } from '../../config/logger.js';
import { AppError } from '../../errors/app-error.js';
import type { RateLimiter } from '../../services/rate-limiter.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { runWithActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import type { AdminTokenService } from './admin-token.js';
import { AdminModel } from './admin.model.js';
import { hashPassword, needsRehash, validatePasswordStrength, verifyPassword } from './password.js';

/**
 * Sign-in of admins and the change of their password.
 *
 * - Wrong email and wrong password look the same (401, same message), and an unknown email costs as much time as
 *   a wrong password (a dummy hash is checked), so the response does not tell which emails are admins.
 * - Attempts are limited per email as well as per IP (see the route), so one address cannot be guessed at from
 *   many IPs. The counter store is shared by all instances. If it is down, sign-in is refused (fail closed).
 * - Passwords are stored as scrypt hashes only (password.ts). A hash made with weaker settings is upgraded on the
 *   next successful sign-in.
 */
const ATTEMPT_WINDOW_SECONDS = 15 * 60;
/** Sign-in attempts allowed per email in one window, right or wrong. */
export const ADMIN_LOGIN_ATTEMPTS = 10;
/** Password change attempts allowed per admin in one window. Guards the current password against a stolen token. */
export const ADMIN_PASSWORD_ATTEMPTS = 5;

export interface AdminLoginResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  /** True until the admin replaces the password they were given. Until then only the password change works. */
  mustChangePassword: boolean;
  admin: { id: string; name: string; email: string };
}

export interface AdminAuthService {
  login(input: {
    email: string;
    password: string;
    ip?: string | undefined;
  }): Promise<AdminLoginResult>;
  changePassword(input: {
    adminId: string;
    currentPassword: string;
    newPassword: string;
    ip?: string | undefined;
  }): Promise<{ accessToken: string; tokenType: 'Bearer'; expiresInSeconds: number }>;
}

const badCredentials = (): AppError => new AppError('UNAUTHORIZED', 'Invalid email or password.');

const storeDown = (): AppError =>
  new AppError(
    'SERVICE_UNAVAILABLE',
    'Service temporarily unavailable. Please try again shortly.',
    {
      retryAfterSeconds: 5,
    },
  );

export function createAdminAuthService(deps: {
  tokens: AdminTokenService;
  limiter: RateLimiter;
  clock?: Clock;
}): AdminAuthService {
  const { tokens, limiter } = deps;
  const clock = deps.clock ?? systemClock;
  // Checked when the email is unknown, so that case takes as long as a wrong password.
  let dummyHash: Promise<string> | undefined;
  const getDummyHash = (): Promise<string> =>
    (dummyHash ??= hashPassword('not-a-real-admin-password'));

  async function allow(key: string, limit: number, message: string): Promise<void> {
    let result;
    try {
      result = await limiter.consume(key, { limit, windowSeconds: ATTEMPT_WINDOW_SECONDS });
    } catch (error) {
      getLogger().warn({ err: error }, 'Admin sign-in counter unavailable, refusing the request');
      throw storeDown();
    }
    if (!result.allowed) {
      throw new AppError('RATE_LIMITED', message, { retryAfterSeconds: result.retryAfterSeconds });
    }
  }

  return {
    async login({ email, password, ip }) {
      const normalized = email.trim().toLowerCase();
      await allow(
        `admin-login:${createHash('sha256').update(normalized).digest('hex').slice(0, 32)}`,
        ADMIN_LOGIN_ATTEMPTS,
        'Too many sign-in attempts. Try again later.',
      );

      const admin = await AdminModel.findOne({ email: normalized }).select('+passwordHash');
      const stored = admin?.passwordHash ?? (await getDummyHash());
      const passwordOk = await verifyPassword(password, stored);
      if (!admin || !admin.isActive || !passwordOk) {
        getLogger().warn(
          { known: admin !== null, active: admin?.isActive },
          'Admin sign-in refused',
        );
        throw badCredentials();
      }

      const adminId = String(admin._id);
      const now = clock.now();
      const update: Record<string, unknown> = { lastLoginAt: now };
      if (needsRehash(stored)) update['passwordHash'] = await hashPassword(password);
      await AdminModel.updateOne({ _id: admin._id }, { $set: update });

      await runWithActor({ type: 'admin', id: adminId, ...(ip ? { ip } : {}) }, () =>
        recordAudit({ action: 'admin.login', entity: 'admin', entityId: adminId }),
      );

      const { token, expiresInSeconds } = await tokens.sign(adminId, admin.tokenVersion ?? 0);
      return {
        accessToken: token,
        tokenType: 'Bearer',
        expiresInSeconds,
        mustChangePassword: admin.mustChangePassword,
        admin: { id: adminId, name: admin.name, email: admin.email },
      };
    },

    async changePassword({ adminId, currentPassword, newPassword, ip }) {
      await allow(
        `admin-password:${adminId}`,
        ADMIN_PASSWORD_ATTEMPTS,
        'Too many attempts. Try again later.',
      );
      const admin = await AdminModel.findOne({ _id: adminId, isActive: true }).select(
        '+passwordHash',
      );
      if (!admin) throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');

      if (!(await verifyPassword(currentPassword, admin.passwordHash))) {
        throw new AppError('VALIDATION_ERROR', 'The current password is not correct.', {
          errors: [{ path: 'current_password', message: 'The current password is not correct' }],
        });
      }
      const problems = validatePasswordStrength(newPassword, { email: admin.email });
      if (newPassword === currentPassword)
        problems.push('must be different from the current password');
      if (problems.length > 0) {
        throw new AppError('VALIDATION_ERROR', 'The new password is not acceptable.', {
          errors: problems.map((problem) => ({
            path: 'new_password',
            message: `The password ${problem}`,
          })),
        });
      }

      const now = clock.now();
      const updated = await AdminModel.findOneAndUpdate(
        { _id: admin._id },
        {
          $set: {
            passwordHash: await hashPassword(newPassword),
            mustChangePassword: false,
            passwordChangedAt: now,
          },
          $inc: { tokenVersion: 1 },
        },
        { returnDocument: 'after' },
      ).lean();
      if (!updated) throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');
      await runWithActor({ type: 'admin', id: adminId, ...(ip ? { ip } : {}) }, () =>
        recordAudit({ action: 'admin.password_changed', entity: 'admin', entityId: adminId }),
      );
      // Every earlier token carries the old tokenVersion and stops working at once, even within the same second.
      const { token, expiresInSeconds } = await tokens.sign(adminId, updated.tokenVersion ?? 1);
      return { accessToken: token, tokenType: 'Bearer', expiresInSeconds };
    },
  };
}
