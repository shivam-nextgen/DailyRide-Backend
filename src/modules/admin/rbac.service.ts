import type { ClientSession, Types } from 'mongoose';
import { asId, isObjectIdString } from '../../types/ids.js';
import type { AdminPrincipal } from '../../types/auth.js';
import { AdminModel, RoleModel, RolePermissionModel } from './admin.model.js';
import { isPermission, PERMISSIONS, SUPER_ADMIN_ROLE } from './permissions.js';

const DUPLICATE_KEY = 11000;

/** An upsert racing another upsert can fail on the unique index. The loser retries and finds the row. */
async function upsertOnce<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: number }).code !== DUPLICATE_KEY) throw error;
    return run();
  }
}

/**
 * Makes sure the built-in `super_admin` role exists and holds every permission in the catalog,
 * including ones added since it was created. Safe to call repeatedly and concurrently.
 */
export async function syncSuperAdminRole(
  options: { session?: ClientSession } = {},
): Promise<Types.ObjectId> {
  const queryOptions = options.session ? { session: options.session } : {};

  const role = await upsertOnce(() =>
    RoleModel.findOneAndUpdate(
      { name: SUPER_ADMIN_ROLE },
      {
        $setOnInsert: {
          name: SUPER_ADMIN_ROLE,
          description: 'Full access to every admin function',
          isSystem: true,
          schemaVersion: 1,
        },
      },
      { upsert: true, returnDocument: 'after', ...queryOptions },
    ),
  );
  if (!role) throw new Error('Could not create the super_admin role');

  for (const permissionKey of PERMISSIONS) {
    await upsertOnce(() =>
      RolePermissionModel.updateOne(
        { roleId: role._id, permissionKey },
        { $setOnInsert: { roleId: role._id, permissionKey, schemaVersion: 1 } },
        { upsert: true, ...queryOptions },
      ),
    );
  }
  return role._id;
}

/**
 * Builds the principal for an admin from the database: their role and its permissions.
 * Returns null when the admin does not exist, is deactivated, or has no valid role, so a
 * deactivated admin loses access on their next request even if they still hold a token.
 * Keys no longer in the permission catalog are ignored.
 */
export async function loadAdminPrincipal(adminId: string): Promise<AdminPrincipal | null> {
  if (!isObjectIdString(adminId)) return null;
  const admin = await AdminModel.findOne({ _id: adminId, isActive: true }).lean();
  if (!admin) return null;
  const role = await RoleModel.findById(admin.roleId).lean();
  if (!role) return null;

  const rows = await RolePermissionModel.find({ roleId: role._id }).select('permissionKey').lean();
  return {
    kind: 'admin',
    adminId: asId<'Admin'>(String(admin._id)),
    roleId: String(role._id),
    permissions: new Set(rows.map((row) => row.permissionKey).filter(isPermission)),
  };
}
