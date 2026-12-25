import type { RequestHandler } from 'express';
import { getAuthenticatedAdminId } from '@/middlewares/request-auth.js';
import { successBody } from '@/utils/response.js';
import type { AdminAuthService } from '../interfaces/admin-auth.interface.js';
import type {
  AdminChangePasswordBody,
  AdminLoginBody,
} from '../validations/admin-auth.validation.js';

export interface AdminAuthController {
  login: RequestHandler;
  changePassword: RequestHandler;
}

/** Creates HTTP controller handlers for admin sign-in and password change. */
export function createAdminAuthController(service: AdminAuthService): AdminAuthController {
  return {
    async login(req, res) {
      const body = req.body as AdminLoginBody;
      const result = await service.login({
        email: body.email,
        password: body.password,
        ip: req.ip,
      });
      res.status(200).json(successBody(result, 'Signed in'));
    },

    async changePassword(req, res) {
      const adminId = getAuthenticatedAdminId(req);
      const body = req.body as AdminChangePasswordBody;
      const result = await service.changePassword({
        adminId,
        currentPassword: body.current_password,
        newPassword: body.new_password,
        ip: req.ip,
      });
      res.status(200).json(successBody(result, 'Password changed'));
    },
  };
}
