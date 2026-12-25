import type { Types } from 'mongoose';
import { countField, createSchema, defineModel, enumField, lockFields } from '@/database/index.js';
import { Gender, Language, UserRole, UserStatus } from '@/types/enums.js';

/**
 * A passenger or a driver account. A mobile number belongs to exactly one account (unique index
 * `mobile_unique`). Profile photos live in private object storage under `profilePhotoKey`.
 */
export interface User {
  role: UserRole;
  /** All enabled roles for this account (defaults to `[role]` for legacy docs). */
  roles?: UserRole[] | undefined;
  name?: string | undefined;
  /** Not verified. Stored lowercase. */
  email?: string | undefined;
  gender?: Gender | undefined;
  /** Date of birth as a UTC midnight date. */
  dob?: Date | undefined;
  /** Optional residential address collected during driver KYC onboarding. */
  address?: string | undefined;
  city?: string | undefined;
  /** 6-digit Indian pincode. */
  pincode?: string | undefined;
  /** Optional emergency contact mobile number in E.164 format (+91...). */
  emergencyContact?: string | undefined;
  /** Private object-storage key for the profile photo. */
  profilePhotoKey?: string | undefined;
  countryCode: '+91';
  /** E.164, for example +919876543210. Never changes. */
  mobile: string;
  language: Language;
  isMobileVerified: boolean;
  status: UserStatus;
  ratingAvg: number;
  ratingCount: number;
  lastLoginAt?: Date | undefined;
  deletedAt?: Date | undefined;
}

/** Hydrated lean or Mongoose document shape for `User`. */
export type UserDocument = User & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };

const userSchema = createSchema(
  {
    // Never changes through the application (see lockFields below). immutable covers documents, lockFields covers queries.
    role: { ...enumField(UserRole), immutable: true },
    roles: {
      type: [String],
      enum: UserRole.values,
      default: function (this: { role?: UserRole }) {
        return this.role ? [this.role] : ['passenger'];
      },
    },
    name: { type: String, trim: true, maxlength: 100 },
    email: { type: String, trim: true, lowercase: true, maxlength: 254 },
    gender: enumField(Gender, { required: false }),
    dob: { type: Date },
    address: { type: String, trim: true, maxlength: 300 },
    city: { type: String, trim: true, maxlength: 100 },
    pincode: { type: String, match: /^\d{6}$/ },
    emergencyContact: { type: String, match: /^\+91[6-9]\d{9}$/ },
    profilePhotoKey: { type: String, trim: true, maxlength: 256 },
    countryCode: { type: String, required: true, enum: ['+91'], default: '+91' },
    mobile: { type: String, required: true, immutable: true, match: /^\+91[6-9]\d{9}$/ },
    language: enumField(Language, { default: 'en' }),
    isMobileVerified: { type: Boolean, required: true, default: false },
    status: enumField(UserStatus, { default: 'active' }),
    ratingAvg: { type: Number, required: true, default: 0, min: 0, max: 5 },
    ratingCount: countField({ default: 0 }),
    lastLoginAt: { type: Date },
    deletedAt: { type: Date },
  },
  { collection: 'users' },
);

lockFields(userSchema, ['mobile', 'role']);

/** Mongoose model for passenger and driver accounts (`users`). */
export const UserModel = defineModel<User>('User', userSchema);

/** Returns the deduplicated list of enabled roles, falling back to `[user.role]` for legacy docs. */
export function effectiveUserRoles(user: {
  role: UserRole;
  roles?: readonly UserRole[] | undefined;
}): UserRole[] {
  if (!user.roles || user.roles.length === 0) return [user.role];
  return [...new Set(user.roles)];
}
