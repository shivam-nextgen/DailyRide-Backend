import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedUser, getAuthenticatedUserId } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { UsersRouterDependencies } from '../interfaces/users.interface.js';
import type {
  RoleSwitchBody,
  UpdateLanguageBody,
  UpdateProfileBody,
} from '../validations/users.validation.js';

/** HTTP controller adapters for self-service user profile and dual-role endpoints. */
export interface UsersController {
  getMyProfile: RequestHandler;
  updateMyProfile: RequestHandler;
  updateMyLanguage: RequestHandler;
  enableRole: RequestHandler;
  switchRole: RequestHandler;
}

/** Creates the HTTP controller adapter delegating `/users/me` operations to `ProfileService`. */
export function createUsersController({
  profile,
  signAccessToken,
}: Pick<UsersRouterDependencies, 'profile' | 'signAccessToken'>): UsersController {
  return {
    async getMyProfile(req, res) {
      res.status(200).json(successBody(await profile.get(getAuthenticatedUserId(req)), 'OK'));
    },

    async updateMyProfile(req, res) {
      const result = await profile.update(
        getAuthenticatedUserId(req),
        req.body as UpdateProfileBody,
        req.file?.buffer,
      );
      res.status(200).json(successBody(result, 'Profile updated'));
    },

    async updateMyLanguage(req, res) {
      const { language } = req.body as UpdateLanguageBody;
      const result = await profile.setLanguage(getAuthenticatedUserId(req), language);
      res.status(200).json(successBody(result, 'Language updated'));
    },

    async enableRole(req, res) {
      const { role } = req.body as RoleSwitchBody;
      const result = await profile.enableRole(getAuthenticatedUserId(req), role);
      res.status(200).json(successBody(result, `${role} role enabled`));
    },

    async switchRole(req, res) {
      const principal = getAuthenticatedUser(req);
      if (!signAccessToken) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Role switching is not configured.');
      }
      const { role } = req.body as RoleSwitchBody;
      const updatedProfile = await profile.assertRoleEnabled(principal.userId, role);
      const signed = await signAccessToken({
        userId: principal.userId,
        role,
        sessionId: principal.sessionId,
      });
      res.status(200).json(
        successBody(
          {
            accessToken: signed.token,
            tokenType: 'Bearer',
            expiresInSeconds: signed.expiresInSeconds,
            activeRole: role,
            roles: updatedProfile.roles,
            profile: updatedProfile,
          },
          'Active role switched',
        ),
      );
    },
  };
}
