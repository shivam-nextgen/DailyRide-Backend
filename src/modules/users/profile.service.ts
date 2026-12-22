import { AppError } from '../../errors/app-error.js';
import type { Gender, Language, UserRole } from '../../types/enums.js';
import { UserModel, type UserDocument } from './user.model.js';
import type { UpdateProfileBody } from './users.validation.js';

/**
 * The signed-in person's own profile. Every operation takes the user id from the access token (never from the
 * request), so a person can only read and change their own profile. There is no id in any path or body to tamper
 * with. Fields that define the account (role, mobile number, status, ratings) cannot be changed here.
 */
export interface Profile {
  id: string;
  role: UserRole;
  mobile: string;
  name: string | null;
  email: string | null;
  gender: Gender | null;
  /** `YYYY-MM-DD`. */
  dob: string | null;
  language: Language;
  /** False until the person has given a name. The app uses it to show the profile screen. */
  profileComplete: boolean;
  ratingAvg: number;
  ratingCount: number;
  createdAt: string;
}

export interface ProfileService {
  get(userId: string): Promise<Profile>;
  update(userId: string, patch: UpdateProfileBody): Promise<Profile>;
  setLanguage(userId: string, language: Language): Promise<Profile>;
}

export function toProfile(user: UserDocument): Profile {
  return {
    id: user._id.toHexString(),
    role: user.role,
    mobile: user.mobile,
    name: user.name ?? null,
    email: user.email ?? null,
    gender: user.gender ?? null,
    dob: user.dob ? user.dob.toISOString().slice(0, 10) : null,
    language: user.language,
    profileComplete: user.name !== undefined && user.name !== '',
    ratingAvg: user.ratingAvg,
    ratingCount: user.ratingCount,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Why an update found nothing: the account is gone (401) or it may not be used (403). */
async function explainMissing(userId: string): Promise<AppError> {
  const user = (await UserModel.findById(userId).select('status').lean()) as {
    status: string;
  } | null;
  return user
    ? new AppError('FORBIDDEN', 'This account cannot be used.')
    : new AppError('UNAUTHORIZED', 'Authentication required');
}

export function createProfileService(): ProfileService {
  async function readActive(userId: string): Promise<Profile> {
    const user = (await UserModel.findOne({
      _id: userId,
      status: 'active',
    }).lean()) as UserDocument | null;
    if (!user) throw await explainMissing(userId);
    return toProfile(user);
  }

  async function changeActive(
    userId: string,
    set: Record<string, unknown>,
    unset: Record<string, 1>,
  ): Promise<Profile> {
    // One atomic update of exactly the fields that were sent. Parallel updates of different fields cannot
    // overwrite each other. Only an active account can change.
    const user = (await UserModel.findOneAndUpdate(
      { _id: userId, status: 'active' },
      {
        ...(Object.keys(set).length > 0 ? { $set: set } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      },
      { returnDocument: 'after' },
    ).lean()) as UserDocument | null;
    if (!user) throw await explainMissing(userId);
    return toProfile(user);
  }

  return {
    get: readActive,

    update(userId, patch) {
      const set: Record<string, unknown> = {};
      const unset: Record<string, 1> = {};
      if (patch.name !== undefined) set['name'] = patch.name;
      if (patch.email !== undefined) {
        if (patch.email === null) unset['email'] = 1;
        else set['email'] = patch.email;
      }
      if (patch.gender !== undefined) {
        if (patch.gender === null) unset['gender'] = 1;
        else set['gender'] = patch.gender;
      }
      if (patch.dob !== undefined) {
        if (patch.dob === null) unset['dob'] = 1;
        else set['dob'] = new Date(`${patch.dob}T00:00:00.000Z`);
      }
      return changeActive(userId, set, unset);
    },

    setLanguage(userId, language) {
      return changeActive(userId, { language }, {});
    },
  };
}
