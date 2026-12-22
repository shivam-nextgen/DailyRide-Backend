import type { Permission } from '../modules/admin/permissions.js';
import type { AdminId, UserId } from './ids.js';
import type { UserRole } from './enums.js';

/** An authenticated admin and the permissions of their role, resolved when the request starts. */
export interface AdminPrincipal {
  kind: 'admin';
  adminId: AdminId;
  roleId: string;
  permissions: ReadonlySet<Permission>;
}

/** An authenticated passenger or driver. A mobile number has exactly one role. */
export interface UserPrincipal {
  kind: 'user';
  userId: UserId;
  role: UserRole;
  /** The sign-in this request belongs to. Logout ends exactly this session. */
  sessionId: string;
}

/** Set on `req.auth` by the authentication middleware (task C03 for users, admin login for admins). */
export type Principal = AdminPrincipal | UserPrincipal;
