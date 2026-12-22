import { randomBytes } from 'node:crypto';
import { AdminModel, RoleModel, RolePermissionModel } from '../../src/modules/admin/admin.model.js';
import { hashPassword } from '../../src/modules/admin/password.js';
import type { Permission } from '../../src/modules/admin/permissions.js';

export const TEST_ADMIN_PASSWORD = 'violet-lantern-ocean-42';

export interface TestAdmin {
  id: string;
  email: string;
  password: string;
  roleId: string;
}

export interface CreateAdminOptions {
  /** What the role of this admin may do. */
  permissions: readonly Permission[];
  password?: string;
  email?: string;
  mustChangePassword?: boolean;
  isActive?: boolean;
  /** A ready-made hash, for tests of old hash settings. */
  passwordHash?: string;
}

/** An admin with a role of its own that holds exactly the given permissions. Needs the unique indexes. */
export async function createTestAdmin(options: CreateAdminOptions): Promise<TestAdmin> {
  const suffix = randomBytes(5).toString('hex');
  const password = options.password ?? TEST_ADMIN_PASSWORD;
  const role = await RoleModel.create({ name: `test_role_${suffix}`, isSystem: false });
  if (options.permissions.length > 0) {
    await RolePermissionModel.insertMany(
      options.permissions.map((permissionKey) => ({ roleId: role._id, permissionKey })),
    );
  }
  const email = options.email ?? `admin-${suffix}@dailyride.test`;
  const admin = await AdminModel.create({
    name: `Admin ${suffix}`,
    email,
    passwordHash: options.passwordHash ?? (await hashPassword(password)),
    roleId: role._id,
    isActive: options.isActive ?? true,
    mustChangePassword: options.mustChangePassword ?? false,
  });
  return { id: String(admin._id), email, password, roleId: String(role._id) };
}
