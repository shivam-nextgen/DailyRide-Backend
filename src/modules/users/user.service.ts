import type { ClientSession, Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { Language, UserRole, UserStatus } from '../../types/enums.js';
import { effectiveUserRoles, UserModel, type UserDocument } from './user.model.js';

const DUPLICATE_KEY = 11000;

/** What other modules may know about a user. */
export interface UserSummary {
  id: string;
  role: UserRole;
  roles: UserRole[];
  status: UserStatus;
  name: string | null;
  language: Language;
}

function summarize(user: UserDocument): UserSummary {
  return {
    id: user._id.toHexString(),
    role: user.role,
    roles: effectiveUserRoles(user),
    status: user.status,
    name: user.name ?? null,
    language: user.language,
  };
}

/**
 * One mobile number is one account with one role (passenger or driver). This is the only place an account is
 * created, and it enforces the rule:
 *
 * - An existing number signs in with the role it was registered with. The other app gets ROLE_MISMATCH, and
 *   the refused attempt writes nothing, so the account is exactly as it was.
 * - An unknown number gets an account with the role of the app that is signing in. Two first sign-ins racing
 *   (even from different apps) cannot create two accounts: the unique index on `mobile` lets one insert win,
 *   and the loser reads the winner's account and is judged by the same rule.
 * - A blocked or deleted account cannot sign in.
 *
 * Nothing changes the role afterwards: the field is immutable and locked in the model. A correction by an
 * admin is a separate, audited operation (admin task H02).
 */
export async function findOrCreateUserForLogin(input: {
  mobile: string;
  role: UserRole;
}): Promise<{ user: UserSummary; created: boolean }> {
  const { mobile, role } = input;

  const admit = (doc: UserDocument, created: boolean) => {
    const user = summarize(doc);
    if (!user.roles.includes(role)) {
      // The message does not reveal which other role the number has.
      throw new AppError(
        'ROLE_MISMATCH',
        'This mobile number is registered for a different app. Enable this role from your profile first.',
      );
    }
    if (user.status !== 'active') throw new AppError('FORBIDDEN', 'This account cannot sign in.');
    return { user, created };
  };

  const existing = (await UserModel.findOne({ mobile }).lean()) as UserDocument | null;
  if (existing) return admit(existing, false);

  try {
    const created = await UserModel.create({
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
    return admit(created.toObject() as unknown as UserDocument, true);
  } catch (error) {
    if ((error as { code?: number }).code !== DUPLICATE_KEY) throw error;
    // Another sign-in created the account a moment ago. Judge this one against it.
    const winner = (await UserModel.findOne({ mobile }).lean()) as UserDocument | null;
    if (!winner) throw error;
    return admit(winner, false);
  }
}
/** Facts about an account that other modules may need to decide something. Not a profile: it has no contact details. */
export interface UserAccount {
  id: string;
  role: UserRole;
  roles: UserRole[];
  status: UserStatus;
  name: string | null;
  /** Date of birth as a UTC date, or null when not given. */
  dob: Date | null;
}

export async function getUserAccount(userId: string): Promise<UserAccount | null> {
  const doc = (await UserModel.findById(userId)
    .select('role roles status name dob')
    .lean()) as UserDocument | null;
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
export async function getUserStorageOwner(
  userId: string,
): Promise<{ mobile: string; name: string | null } | null> {
  const doc = (await UserModel.findById(userId)
    .select('mobile name')
    .lean()) as UserDocument | null;
  if (!doc) return null;
  return { mobile: doc.mobile, name: doc.name ?? null };
}

/** Minimal profile flags for driver onboarding progress computation. */
export async function getUserProfileSummary(
  userId: string,
): Promise<{ name: string | null; dob: Date | null } | null> {
  const doc = (await UserModel.findById(userId)
    .select('name dob')
    .lean()) as UserDocument | null;
  if (!doc) return null;
  return { name: doc.name ?? null, dob: doc.dob ?? null };
}

/** What an admin who reviews a driver needs to know about the account. Only for admin endpoints. */
export interface UserForAdmin {
  id: string;
  roles: UserRole[];
  name: string | null;
  mobile: string;
  /** `YYYY-MM-DD`, or null when not given. */
  dob: string | null;
  language: Language;
  status: UserStatus;
}

function toAdminView(doc: UserDocument): UserForAdmin {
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

export async function getUserForAdmin(userId: string): Promise<UserForAdmin | null> {
  const doc = (await UserModel.findById(userId).lean()) as UserDocument | null;
  return doc ? toAdminView(doc) : null;
}

/** Several accounts in one query, for a list page. `ids` is bounded by the page size of the caller. */
export async function getUsersForAdmin(ids: readonly string[]): Promise<Map<string, UserForAdmin>> {
  if (ids.length === 0) return new Map();
  const docs = (await UserModel.find({ _id: { $in: ids } }).lean()) as unknown as UserDocument[];
  return new Map(docs.map((doc) => [doc._id.toHexString(), toAdminView(doc)]));
}
export async function getUserSummary(userId: string): Promise<UserSummary | null> {
  const doc = (await UserModel.findById(userId).lean()) as UserDocument | null;
  return doc ? summarize(doc) : null;
}

/** Stamps the sign-in time. Part of the login transaction when a session is given. */
export async function recordLogin(
  userId: Types.ObjectId | string,
  at: Date,
  session?: ClientSession,
): Promise<void> {
  await UserModel.updateOne(
    { _id: userId },
    { $set: { lastLoginAt: at } },
    session ? { session } : {},
  );
}

/** Escapes regex metacharacters so admin search terms cannot trigger ReDoS or injection. */
export function escapeSearchRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Bounded lookup of driver user IDs matching a name or mobile fragment for admin listings. */
export async function searchDriverUserIdsForAdmin(search: string, limit = 200): Promise<string[]> {
  const escaped = escapeSearchRegex(search.trim());
  if (!escaped) return [];
  const regex = new RegExp(escaped, 'i');
  const docs = (await UserModel.find({
    role: 'driver',
    $or: [{ name: regex }, { mobile: regex }],
  })
    .select('_id')
    .limit(limit)
    .lean()) as unknown as { _id: Types.ObjectId }[];
  return docs.map((doc) => doc._id.toHexString());
}
