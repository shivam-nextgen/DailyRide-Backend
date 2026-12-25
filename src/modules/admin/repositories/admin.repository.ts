import type { ClientSession, Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { isObjectIdString } from '@/types/ids.js';
import { PERMISSIONS, SUPER_ADMIN_ROLE } from '@/types/permissions.js';
import { AdminModel, RoleModel, RolePermissionModel } from '../models/admin.model.js';

const MAX_ROLE_PERMISSIONS = 200;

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
    RolePermissionModel.find({ roleId: admin.roleId })
      .select('permissionKey')
      .limit(MAX_ROLE_PERMISSIONS)
      .lean(),
  ]);
  if (!role) return null;
  return { admin, role, permissionKeys: rows.map((row) => row.permissionKey) };
}

/** Loads an admin record with hidden `passwordHash` for credential verification. */
export async function findAdminForLoginByEmail(email: string) {
  return AdminModel.findOne({ email }).select('+passwordHash').lean();
}

/** Persists last login timestamp and optional password hash upgrade after sign-in. */
export async function updateAdminLoginFields(
  adminId: Types.ObjectId,
  update: Record<string, unknown>,
): Promise<void> {
  await AdminModel.updateOne({ _id: adminId }, { $set: update });
}

/** Loads an active admin with hidden `passwordHash` for authenticated password change. */
export async function findActiveAdminForPasswordChange(adminId: string) {
  return AdminModel.findOne({ _id: adminId, isActive: true }).select('+passwordHash').lean();
}

/** Atomically replaces password hash, clears `mustChangePassword`, and bumps `tokenVersion`. */
export async function rotateAdminPassword(
  adminId: Types.ObjectId,
  passwordHash: string,
  now: Date,
) {
  return AdminModel.findOneAndUpdate(
    { _id: adminId },
    {
      $set: {
        passwordHash,
        mustChangePassword: false,
        passwordChangedAt: now,
      },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: 'after' },
  ).lean();
}

/** Finds an active admin ObjectId assigned to `roleId`, if one exists. */
export async function findActiveAdminIdByRole(roleId: Types.ObjectId): Promise<string | null> {
  const existing = await AdminModel.findOne({ roleId, isActive: true }).select('_id').lean();
  return existing ? String(existing._id) : null;
}

/** Creates the initial bootstrap super-admin document inside a transaction. */
export async function createBootstrapAdmin(
  input: { name: string; email: string; passwordHash: string; roleId: Types.ObjectId },
  session: ClientSession,
): Promise<string> {
  const [admin] = await AdminModel.create(
    [
      {
        name: input.name,
        email: input.email,
        passwordHash: input.passwordHash,
        roleId: input.roleId,
        isActive: true,
        mustChangePassword: true,
        bootstrap: true,
      },
    ],
    { session },
  );
  if (!admin) throw new Error('Admin was not created');
  return String(admin._id);
}
