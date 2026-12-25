import type { UserDto, UserForAdmin, UserSummary } from '../interfaces/users.interface.js';
import { effectiveUserRoles, type UserDocument } from '../models/user.model.js';

/** Serializes a `UserDocument` into a minimal `UserSummary` for auth and login checks. */
export function toUserSummary(user: UserDocument): UserSummary {
  return {
    id: user._id.toHexString(),
    role: user.role,
    roles: effectiveUserRoles(user),
    status: user.status,
    name: user.name ?? null,
    language: user.language,
  };
}

/** Serializes a `UserDocument` into the admin-facing operational account view. */
export function toUserForAdmin(doc: UserDocument): UserForAdmin {
  return {
    id: doc._id.toHexString(),
    roles: effectiveUserRoles(doc),
    name: doc.name ?? null,
    mobile: doc.mobile,
    dob: doc.dob ? doc.dob.toISOString().slice(0, 10) : null,
    language: doc.language,
    status: doc.status,
  };
}

/** Serializes a `UserDocument` and optional signed photo URL into the public `UserDto`. */
export function toProfile(user: UserDocument, profilePhotoUrl: string | null = null): UserDto {
  return {
    id: user._id.toHexString(),
    role: user.role,
    roles: effectiveUserRoles(user),
    mobile: user.mobile,
    name: user.name ?? null,
    email: user.email ?? null,
    gender: user.gender ?? null,
    dob: user.dob ? user.dob.toISOString().slice(0, 10) : null,
    address: user.address ?? null,
    city: user.city ?? null,
    pincode: user.pincode ?? null,
    emergencyContact: user.emergencyContact ?? null,
    profilePhotoUrl,
    language: user.language,
    profileComplete: user.name !== undefined && user.name !== '',
    ratingAvg: user.ratingAvg,
    ratingCount: user.ratingCount,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Escapes regex metacharacters so admin search terms cannot trigger ReDoS or injection. */
export function escapeSearchRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
