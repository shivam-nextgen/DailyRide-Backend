import type { ClientSession, Types } from 'mongoose';
import type { AdminPrincipal } from '@/types/auth.js';
import { asId } from '@/types/ids.js';
import { isPermission } from '@/types/permissions.js';
import type { AdminAccess } from '../interfaces/admin-auth.interface.js';
import {
  findActiveAdminWithPermissions,
  syncSuperAdminRoleInDb,
} from '../repositories/admin.repository.js';

/**
 * Ensures the built-in `super_admin` role exists and holds every permission in the catalog,
 * including ones added since it was created. Safe to call repeatedly and concurrently.
 */
export async function syncSuperAdminRole(
  options: { session?: ClientSession } = {},
): Promise<Types.ObjectId> {
  return syncSuperAdminRoleInDb(options.session);
}

/**
 * Loads the admin and their role permissions fresh from the database on each request,
 * so deactivating an admin or changing a role takes effect immediately.
 */
export async function loadAdminAccess(adminId: string): Promise<AdminAccess | null> {
  const loaded = await findActiveAdminWithPermissions(adminId);
  if (!loaded) return null;
  const { admin, role, permissionKeys } = loaded;
  return {
    principal: {
      kind: 'admin',
      adminId: asId<'Admin'>(String(admin._id)),
      roleId: String(role._id),
      permissions: new Set(permissionKeys.filter(isPermission)),
    },
    mustChangePassword: admin.mustChangePassword,
    passwordChangedAt: admin.passwordChangedAt,
    tokenVersion: admin.tokenVersion ?? 0,
  };
}

/** Loads only the RBAC `AdminPrincipal` for an active admin ID, or `null` if unavailable. */
export async function loadAdminPrincipal(adminId: string): Promise<AdminPrincipal | null> {
  return (await loadAdminAccess(adminId))?.principal ?? null;
}
