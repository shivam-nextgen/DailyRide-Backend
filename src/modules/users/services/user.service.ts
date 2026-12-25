import type { ClientSession, Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { UserRole } from '@/types/enums.js';
import { escapeSearchRegex, toUserForAdmin, toUserSummary } from '../helpers/user-mapper.helper.js';
import type {
  UserAccount,
  UserForAdmin,
  UserProfileSummary,
  UserStorageOwner,
  UserSummary,
} from '../interfaces/users.interface.js';
import { effectiveUserRoles, type UserDocument } from '../models/user.model.js';
import { createUserRepository } from '../repositories/user.repository.js';

const defaultRepository = createUserRepository();

/**
 * Finds or creates an account for the given mobile and app role.
 * Enforces unique-mobile single-account semantics and rejects mismatched roles or inactive accounts.
 */
export async function findOrCreateUserForLogin(input: {
  mobile: string;
  role: UserRole;
}): Promise<{ user: UserSummary; created: boolean }> {
  const { mobile, role } = input;

  const admit = (doc: UserDocument, created: boolean) => {
    const user = toUserSummary(doc);
    if (!user.roles.includes(role)) {
      throw new AppError(
        'ROLE_MISMATCH',
        'This mobile number is registered for a different app. Enable this role from your profile first.',
      );
    }
    if (user.status !== 'active') throw new AppError('FORBIDDEN', 'This account cannot sign in.');
    return { user, created };
  };

  const existing = await defaultRepository.findByMobile(mobile);
  if (existing) return admit(existing, false);

  try {
    const created = await defaultRepository.createAccount({
      role,
      roles: [role],
      countryCode: '+91',
      mobile,
      language: 'en',
      isMobileVerified: true,
      status: 'active',
      ratingAvg: 0,
      ratingCount: 0,
    });
    return admit(created, true);
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    const winner = await defaultRepository.findByMobile(mobile);
    if (!winner) throw error;
    return admit(winner, false);
  }
}

/** Returns capability and role metadata for `userId` without leaking contact PII. */
export async function getUserAccount(userId: string): Promise<UserAccount | null> {
  const doc = await defaultRepository.findByIdAccount(userId);
  if (!doc) return null;
  return {
    id: doc._id.toHexString(),
    role: doc.role,
    roles: effectiveUserRoles(doc),
    status: doc.status,
    name: doc.name ?? null,
    dob: doc.dob ?? null,
  };
}

/** Minimal identity fields used strictly server-side to name a user's private R2 folder. */
export async function getUserStorageOwner(userId: string): Promise<UserStorageOwner | null> {
  const doc = await defaultRepository.findByIdStorageOwner(userId);
  if (!doc) return null;
  return { mobile: doc.mobile, name: doc.name ?? null };
}

/** Minimal profile flags for driver onboarding progress computation. */
export async function getUserProfileSummary(userId: string): Promise<UserProfileSummary | null> {
  const doc = await defaultRepository.findByIdProfileSummary(userId);
  if (!doc) return null;
  return { name: doc.name ?? null, dob: doc.dob ?? null };
}

/** Returns an admin operational view for one user account. */
export async function getUserForAdmin(userId: string): Promise<UserForAdmin | null> {
  const doc = await defaultRepository.findByIdLean(userId);
  return doc ? toUserForAdmin(doc) : null;
}

/** Batch lookup of user accounts for admin list pages (`ids` bounded by caller page size). */
export async function getUsersForAdmin(ids: readonly string[]): Promise<Map<string, UserForAdmin>> {
  const docs = await defaultRepository.findManyByIds(ids);
  return new Map(docs.map((doc) => [doc._id.toHexString(), toUserForAdmin(doc)]));
}

/** Returns a compact user summary for session refresh checks. */
export async function getUserSummary(userId: string): Promise<UserSummary | null> {
  const doc = await defaultRepository.findByIdSummary(userId);
  return doc ? toUserSummary(doc) : null;
}

/** Stamps `lastLoginAt` inside the sign-in transaction when `session` is provided. */
export async function recordLogin(
  userId: Types.ObjectId | string,
  at: Date,
  session?: ClientSession,
): Promise<void> {
  await defaultRepository.recordLogin(userId, at, session);
}

export { escapeSearchRegex };

/** Bounded lookup of driver user IDs matching a name or mobile fragment for admin listings. */
export async function searchDriverUserIdsForAdmin(search: string, limit = 200): Promise<string[]> {
  const escaped = escapeSearchRegex(search.trim());
  if (!escaped) return [];
  return defaultRepository.searchDriverIds(new RegExp(escaped, 'i'), limit);
}
