import type { ClientSession } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { isObjectIdString } from '@/types/ids.js';
import { PERMISSIONS, SUPER_ADMIN_ROLE } from '@/types/permissions.js';
import { AdminModel, RoleModel, RolePermissionModel } from '../models/admin.model.js';

/** Retries an atomic upsert once if a concurrent racer hits the unique index first. */
async function upsertOnce<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    return run();
  }
}

/** Ensures the built-in `super_admin` role exists with every declared permission. */
export async function syncSuperAdminRoleInDb(session?: ClientSession) {
  const queryOptions = session ? { session } : {};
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

/** Loads active admin, role, and granted permission keys for RBAC evaluation. */
export async function findActiveAdminWithPermissions(adminId: string) {
  if (!isObjectIdString(adminId)) return null;
  const admin = await AdminModel.findOne({ _id: adminId, isActive: true }).lean();
  if (!admin) return null;
  const [role, rows] = await Promise.all([
    RoleModel.findById(admin.roleId).lean(),
    RolePermissionModel.find({ roleId: admin.roleId }).select('permissionKey').lean(),
  ]);
  if (!role) return null;
  return { admin, role, permissionKeys: rows.map((row) => row.permissionKey) };
}
