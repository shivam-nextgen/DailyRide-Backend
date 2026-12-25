import type { Types } from 'mongoose';
import { createSchema, defineModel, refField } from '@/database/schema-conventions.js';
import { isPermission } from '@/types/permissions.js';

/** Admin operator account document. Secrets (`passwordHash`, `twoFactorSecretEncrypted`) are `select: false`. */
export interface Admin {
  name: string;
  email: string;
  /** scrypt hash. Excluded from queries by default (`select: false`); never serialised. */
  passwordHash: string;
  roleId: Types.ObjectId;
  isActive: boolean;
  /** True until the admin sets their own password (set for the seeded first admin). */
  mustChangePassword: boolean;
  /** True only for the admin created by the bootstrap command. A unique index allows at most one. */
  bootstrap?: boolean;
  twoFactorSecretEncrypted?: string;
  lastLoginAt?: Date;
  /** Set when the admin changes their password. Tokens issued before it stop working. */
  passwordChangedAt?: Date;
  /** Incremented whenever old admin tokens must stop working immediately (even within the same second). */
  tokenVersion?: number;
}

const adminSchema = createSchema(
  {
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
    passwordHash: { type: String, required: true, select: false },
    roleId: refField('roles'),
    isActive: { type: Boolean, required: true, default: true },
    mustChangePassword: { type: Boolean, required: true, default: false },
    bootstrap: { type: Boolean },
    twoFactorSecretEncrypted: { type: String, select: false },
    lastLoginAt: { type: Date },
    passwordChangedAt: { type: Date },
    tokenVersion: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: { validator: Number.isSafeInteger, message: 'tokenVersion must be an integer' },
    },
  },
  { collection: 'admins' },
);

// Never serialise secrets, even if a query explicitly selected them.
adminSchema.set('toJSON', {
  ...(adminSchema.get('toJSON') as object),
  transform: (_doc: unknown, ret: Record<string, unknown>) => {
    delete ret['passwordHash'];
    delete ret['twoFactorSecretEncrypted'];
    delete ret['__v'];
    if (ret['_id'] !== undefined) {
      ret['id'] = (ret['_id'] as Types.ObjectId).toString();
      delete ret['_id'];
    }
    return ret;
  },
});

export const AdminModel = defineModel<Admin>('Admin', adminSchema);

/** Named RBAC role assigned to admins. */
export interface Role {
  name: string;
  description?: string;
  /** System roles are created by the application and cannot be renamed or deleted by admins. */
  isSystem: boolean;
}

const roleSchema = createSchema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      match: /^[a-z][a-z0-9_]{1,49}$/,
    },
    description: { type: String, maxlength: 200 },
    isSystem: { type: Boolean, required: true, default: false },
  },
  { collection: 'roles' },
);

export const RoleModel = defineModel<Role>('Role', roleSchema);

/** Mapping row linking an RBAC role to one catalog permission key. */
export interface RolePermission {
  roleId: Types.ObjectId;
  permissionKey: string;
}

const rolePermissionSchema = createSchema(
  {
    roleId: refField('roles'),
    permissionKey: {
      type: String,
      required: true,
      validate: { validator: isPermission, message: '{PATH} must be a known permission' },
    },
  },
  { collection: 'rolePermissions' },
);

export const RolePermissionModel = defineModel<RolePermission>(
  'RolePermission',
  rolePermissionSchema,
);
