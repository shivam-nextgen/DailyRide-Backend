import type { ClientSession, Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { Language, UserRole, UserStatus } from '../../types/enums.js';
import { UserModel, type UserDocument } from './user.model.js';

const DUPLICATE_KEY = 11000;

/** What other modules may know about a user. */
export interface UserSummary {
  id: string;
  role: UserRole;
  status: UserStatus;
  name: string | null;
  language: Language;
}

function summarize(user: UserDocument): UserSummary {
  return {
    id: user._id.toHexString(),
    role: user.role,
    status: user.status,
    name: user.name ?? null,
    language: user.language,
  };
}

/**
 * Finds the account for a verified mobile number, or creates it with the role of the app that is signing in.
 *
 * The create is one atomic upsert on the unique mobile index, so two simultaneous first logins end up with
 * one account. A number registered with the other role is refused (ROLE_MISMATCH), and so is an account that
 * is blocked or deleted. Role handling is finalised in task C04.
 */
export async function findOrCreateUserForLogin(input: {
  mobile: string;
  role: UserRole;
}): Promise<{ user: UserSummary; created: boolean }> {
  const { mobile, role } = input;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = (await UserModel.findOneAndUpdate(
        { mobile },
        {
          $setOnInsert: {
            role,
            countryCode: '+91',
            language: 'en',
            isMobileVerified: true,
            status: 'active',
            ratingAvg: 0,
            ratingCount: 0,
          },
        },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true },
      ).lean()) as unknown as {
        value: UserDocument | null;
        lastErrorObject?: { updatedExisting?: boolean };
      };
      const doc = result.value;
      if (!doc) throw new Error('User upsert returned no document');
      const user = summarize(doc);
      if (user.role !== role) {
        throw new AppError(
          'ROLE_MISMATCH',
          'This mobile number is registered for a different app. Use the app you signed up with.',
        );
      }
      if (user.status !== 'active') {
        throw new AppError('FORBIDDEN', 'This account cannot sign in.');
      }
      return { user, created: result.lastErrorObject?.updatedExisting === false };
    } catch (error) {
      // Two first logins raced and the other one inserted the document first: read it on the next pass.
      if ((error as { code?: number }).code === DUPLICATE_KEY && attempt === 0) continue;
      throw error;
    }
  }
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
