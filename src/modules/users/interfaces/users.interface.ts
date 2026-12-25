import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { MalwareScanner } from '@/services/malware-scan.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type { ObjectStorage } from '@/services/storage/index.js';
import type { Gender, Language, UserRole, UserStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { User, UserDocument } from '../models/user.model.js';
import type { UpdateProfileBody } from '../validations/users.validation.js';

/** Minimal user summary exposed to auth, sessions, and login flows. */
export interface UserSummary {
  id: string;
  role: UserRole;
  roles: UserRole[];
  status: UserStatus;
  name: string | null;
  language: Language;
}

/** Account capability snapshot shared with peer modules without leaking PII. */
export interface UserAccount {
  id: string;
  role: UserRole;
  roles: UserRole[];
  status: UserStatus;
  name: string | null;
  /** Date of birth as a UTC date, or null when not given. */
  dob: Date | null;
}

/** Minimal owner fields used strictly server-side to name a private object-storage folder. */
export interface UserStorageOwner {
  mobile: string;
  name: string | null;
}

/** Minimal profile completion fields used by driver onboarding progress checks. */
export interface UserProfileSummary {
  name: string | null;
  dob: Date | null;
}

/** User projection exposed exclusively to admin review and ops endpoints. */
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

/** Public user profile DTO returned by `/users/me` endpoints. */
export interface UserDto {
  id: string;
  role: UserRole;
  /** All enabled roles for this single account (e.g. `['passenger']` or `['passenger', 'driver']`). */
  roles: UserRole[];
  mobile: string;
  name: string | null;
  email: string | null;
  gender: Gender | null;
  /** `YYYY-MM-DD`. */
  dob: string | null;
  address: string | null;
  city: string | null;
  pincode: string | null;
  emergencyContact: string | null;
  /** Short-lived signed URL for the private profile photo, or `null` when none is set. */
  profilePhotoUrl: string | null;
  language: Language;
  /** False until the person has given a name. The app uses it to show the profile screen. */
  profileComplete: boolean;
  ratingAvg: number;
  ratingCount: number;
  createdAt: string;
}

/** Backwards-compatible profile DTO alias. */
export type Profile = UserDto;

/** Options accepted by `createProfileService`. */
export interface ProfileServiceOptions {
  clock?: Clock;
  storage?: ObjectStorage;
  scanner?: MalwareScanner;
  signedUrlTtlSeconds?: number;
}

/** Signed-in user self-service profile, language, photo, and dual-role management service. */
export interface ProfileService {
  get(userId: string): Promise<UserDto>;
  update(userId: string, patch: UpdateProfileBody, photo?: Buffer): Promise<UserDto>;
  setLanguage(userId: string, language: Language): Promise<UserDto>;
  enableRole(userId: string, role: UserRole): Promise<UserDto>;
  assertRoleEnabled(userId: string, role: UserRole): Promise<UserDto>;
}

/** Account fields needed to validate age and photo folder ownership during profile updates. */
export interface UserProfileUpdateAccount {
  role: UserRole;
  roles?: UserRole[] | undefined;
  status: string;
  mobile?: string | undefined;
  name?: string | undefined;
  profilePhotoKey?: string | undefined;
}

/** Mongoose persistence contract for user account queries and atomic profile mutations. */
export interface UserRepository {
  findByMobile(mobile: string): Promise<UserDocument | null>;
  createAccount(
    doc: Omit<
      User,
      | 'name'
      | 'email'
      | 'gender'
      | 'dob'
      | 'address'
      | 'city'
      | 'pincode'
      | 'emergencyContact'
      | 'profilePhotoKey'
      | 'lastLoginAt'
      | 'deletedAt'
    >,
  ): Promise<UserDocument>;
  findByIdSummary(userId: string): Promise<UserDocument | null>;
  findByIdAccount(userId: string): Promise<UserDocument | null>;
  findByIdStorageOwner(userId: string): Promise<UserDocument | null>;
  findByIdProfileSummary(userId: string): Promise<UserDocument | null>;
  findByIdLean(userId: string): Promise<UserDocument | null>;
  findManyByIds(ids: readonly string[]): Promise<UserDocument[]>;
  recordLogin(userId: Types.ObjectId | string, at: Date, session?: ClientSession): Promise<void>;
  searchDriverIds(regex: RegExp, limit: number): Promise<string[]>;
  findActiveById(userId: string): Promise<UserDocument | null>;
  updateActiveAtomically(
    userId: string,
    set: Record<string, unknown>,
    unset: Record<string, 1>,
  ): Promise<UserDocument | null>;
  findStatusById(userId: string): Promise<{ status: string } | null>;
  findAccountForProfileUpdate(userId: string): Promise<UserProfileUpdateAccount | null>;
  findAccountForRoleEnable(userId: string): Promise<UserDocument | null>;
  enableAccountRole(userId: string, nextRoles: UserRole[]): Promise<UserDocument | null>;
}

/** Dependencies accepted by `createUsersRouter` and `createUsersController`. */
export interface UsersRouterDependencies {
  profile: ProfileService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
  /** Signs a rotated access token when switching between enabled roles on the same account. */
  signAccessToken?: (claims: {
    userId: string;
    role: UserRole;
    sessionId: string;
  }) => Promise<{ token: string; expiresInSeconds: number }>;
  /** Optional rate limiter applied only to multipart photo uploads on `PUT /users/me`. */
  limiter?: RateLimiter;
  /** Max profile photo uploads per user per hour when `limiter` is provided. */
  uploadsPerHour?: number;
}
