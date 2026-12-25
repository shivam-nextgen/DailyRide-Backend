import { z } from 'zod';

/**
 * Admin permission catalog: the single source of truth for what an admin role can be granted.
 * Keys are `area.action`. Roles store these keys in `rolePermissions`; a key that is not in this
 * list is ignored when permissions are loaded (fail closed), so removing a permission here
 * revokes it everywhere.
 *
 * Add a permission here when a feature needs a new gate, then call `syncSuperAdminPermissions()`
 * (the seed command does this) so the super admin role receives it.
 */
export const PERMISSIONS = [
  'dashboard.view',
  'passengers.read',
  'passengers.manage', // block / unblock
  'drivers.read',
  'drivers.review', // KYC and document approval
  'drivers.manage', // suspend / reactivate / strikes
  'vehicles.review',
  'rides.read',
  'rides.manage', // cancel
  'bookings.read',
  'bookings.manage', // cancellation, refunds, settlement exceptions
  'wallets.read',
  'wallets.freeze',
  'wallets.adjust', // audited manual adjustment
  'payments.read',
  'payments.manage', // refunds and reconciliation
  'payouts.read',
  'payouts.manage', // approve, reject, mark paid
  'sos.read',
  'sos.manage',
  'support.read',
  'support.manage',
  'reviews.moderate',
  'masterdata.manage', // vehicle types, document types, service areas, CMS, banners
  'notifications.broadcast',
  'settings.read',
  'settings.manage', // commission, fares, detour, vehicle activation, payouts
  'roles.manage', // roles and permissions
  'admins.manage', // create, deactivate sub-admins
  'reports.read',
  'reports.export',
  'audit.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Zod schema validating a known admin permission key. */
export const permissionSchema = z.enum(PERMISSIONS);

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);

/** Type guard verifying that an untrusted string is a declared admin permission. */
export function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && PERMISSION_SET.has(value);
}

/** Name of the built-in role that holds every permission. */
export const SUPER_ADMIN_ROLE = 'super_admin';
