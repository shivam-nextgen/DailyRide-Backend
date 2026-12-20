import type { Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
} from '../../database/schema-conventions.js';
import { Language, UserRole, UserStatus } from '../../types/enums.js';

/**
 * A passenger or a driver. A mobile number belongs to exactly one account and one role (unique index
 * `mobile_unique`). Profile fields (email, gender, date of birth, photo) arrive with the profile tasks.
 */
export interface User {
  role: UserRole;
  name?: string | undefined;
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

export type UserDocument = User & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };

const userSchema = createSchema(
  {
    role: enumField(UserRole),
    name: { type: String, trim: true, maxlength: 100 },
    countryCode: { type: String, required: true, enum: ['+91'], default: '+91' },
    mobile: { type: String, required: true, match: /^\+[1-9]\d{7,14}$/ },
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

// The number identifies the account for good. Role corrections are an audited admin action, not an update here.
lockFields(userSchema, ['mobile']);

export const UserModel = defineModel<User>('User', userSchema);
