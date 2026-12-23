import { randomUUID } from 'node:crypto';
import { getLogger } from '../../config/logger.js';
import { AppError } from '../../errors/app-error.js';
import type { MalwareScanner, ScanVerdict } from '../../services/malware-scan.js';
import type { ObjectStorage } from '../../services/storage/index.js';
import type { Gender, Language, UserRole } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { detectImageType, IMAGE_EXTENSIONS } from '../../utils/image-type.js';
import { UserModel, type UserDocument } from './user.model.js';
import { assertDobMeetsRoleAge, type UpdateProfileBody } from './users.validation.js';

/** Hard cap for profile photos (2 MB). Enforced before reading and again in the service. */
export const MAX_PROFILE_PHOTO_BYTES = 2 * 1024 * 1024;
const SCAN_TIMEOUT_MS = 10_000;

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
  /** Short-lived signed URL for the private profile photo, or `null` when none is set. */
  profilePhotoUrl: string | null;
  language: Language;
  /** False until the person has given a name. The app uses it to show the profile screen. */
  profileComplete: boolean;
  ratingAvg: number;
  ratingCount: number;
  createdAt: string;
}

export interface ProfileServiceOptions {
  clock?: Clock;
  storage?: ObjectStorage;
  scanner?: MalwareScanner;
  signedUrlTtlSeconds?: number;
}

export interface ProfileService {
  get(userId: string): Promise<Profile>;
  update(userId: string, patch: UpdateProfileBody, photo?: Buffer): Promise<Profile>;
  setLanguage(userId: string, language: Language): Promise<Profile>;
}

export function toProfile(user: UserDocument, profilePhotoUrl: string | null = null): Profile {
  return {
    id: user._id.toHexString(),
    role: user.role,
    mobile: user.mobile,
    name: user.name ?? null,
    email: user.email ?? null,
    gender: user.gender ?? null,
    dob: user.dob ? user.dob.toISOString().slice(0, 10) : null,
    profilePhotoUrl,
    language: user.language,
    profileComplete: user.name !== undefined && user.name !== '',
    ratingAvg: user.ratingAvg,
    ratingCount: user.ratingCount,
    createdAt: user.createdAt.toISOString(),
  };
}

function photoFieldError(message: string): AppError {
  return new AppError('VALIDATION_ERROR', message, {
    errors: [{ path: 'photo', message }],
  });
}

function storageUnavailable(cause?: unknown): AppError {
  return new AppError(
    'SERVICE_UNAVAILABLE',
    'Could not process the profile photo right now. Please try again.',
    { ...(cause === undefined ? {} : { cause }), retryAfterSeconds: 5 },
  );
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

export function createProfileService(options: ProfileServiceOptions = {}): ProfileService {
  const clock = options.clock ?? systemClock;
  const { storage, scanner, signedUrlTtlSeconds } = options;

  async function attachPhotoUrl(user: UserDocument): Promise<Profile> {
    if (!user.profilePhotoKey || !storage) {
      return toProfile(user, null);
    }
    try {
      const signedUrl = await storage.getSignedUrl(
        user.profilePhotoKey,
        signedUrlTtlSeconds === undefined ? undefined : { ttlSeconds: signedUrlTtlSeconds },
      );
      return toProfile(user, signedUrl);
    } catch (error) {
      getLogger().warn(
        { err: error, key: user.profilePhotoKey },
        'Could not sign profile photo URL',
      );
      return toProfile(user, null);
    }
  }

  async function scanPhoto(body: Buffer, contentType: string): Promise<ScanVerdict> {
    if (!scanner) return { status: 'skipped' };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        scanner.scan({ body, contentType }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Malware scan timed out'));
          }, SCAN_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      getLogger().error({ err: error, scanner: scanner.name }, 'Profile photo malware scan failed');
      throw storageUnavailable(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function removePhotoBestEffort(key: string): Promise<void> {
    if (!storage) return;
    try {
      await storage.delete(key);
    } catch (error) {
      getLogger().warn({ err: error, key }, 'Could not remove previous profile photo');
    }
  }

  async function readActive(userId: string): Promise<Profile> {
    const user = (await UserModel.findOne({
      _id: userId,
      status: 'active',
    }).lean()) as UserDocument | null;
    if (!user) throw await explainMissing(userId);
    return attachPhotoUrl(user);
  }

  async function changeActive(
    userId: string,
    set: Record<string, unknown>,
    unset: Record<string, 1>,
  ): Promise<UserDocument> {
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
    return user;
  }

  return {
    get: readActive,

    async update(userId, patch, photo) {
      const hasTextPatch = Object.values(patch).some((value) => value !== undefined);
      if (!hasTextPatch && photo === undefined) {
        throw new AppError('VALIDATION_ERROR', 'Send at least one field to change', {
          errors: [{ path: 'body', message: 'Send at least one field to change' }],
        });
      }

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

      // Validate the photo bytes before touching the database or object storage.
      let detectedType: ReturnType<typeof detectImageType> = null;
      if (photo !== undefined) {
        if (photo.byteLength === 0) {
          throw photoFieldError('The profile photo is empty');
        }
        if (photo.byteLength > MAX_PROFILE_PHOTO_BYTES) {
          throw new AppError(
            'PAYLOAD_TOO_LARGE',
            `The profile photo is larger than ${String(MAX_PROFILE_PHOTO_BYTES / 1024 / 1024)} MB.`,
          );
        }
        detectedType = detectImageType(photo);
        if (!detectedType) {
          throw photoFieldError('Only JPEG, PNG or WebP images are accepted');
        }
        if (!storage) {
          throw storageUnavailable(new Error('Object storage is not configured'));
        }
        const verdict = await scanPhoto(photo, detectedType);
        if (verdict.status === 'infected') {
          getLogger().warn(
            { userId, signature: verdict.signature },
            'Rejected infected profile photo upload',
          );
          throw photoFieldError('The uploaded photo could not be accepted');
        }
      }

      let previousPhotoKey: string | undefined;
      if (patch.dob !== undefined || photo !== undefined) {
        // Read the immutable account role (and current photo key) from DB so a client can never bypass age rules.
        const account = (await UserModel.findById(userId)
          .select('role status profilePhotoKey')
          .lean()) as {
          role: UserRole;
          status: string;
          profilePhotoKey?: string | undefined;
        } | null;
        if (!account) throw new AppError('UNAUTHORIZED', 'Authentication required');
        if (account.status !== 'active') {
          throw new AppError('FORBIDDEN', 'This account cannot be used.');
        }
        previousPhotoKey = account.profilePhotoKey;

        if (patch.dob !== undefined) {
          if (patch.dob === null) {
            if (account.role === 'driver') {
              throw new AppError('VALIDATION_ERROR', 'Drivers cannot remove their date of birth', {
                errors: [{ path: 'dob', message: 'Drivers cannot remove their date of birth' }],
              });
            }
            unset['dob'] = 1;
          } else {
            assertDobMeetsRoleAge(patch.dob, account.role, clock.now());
            set['dob'] = new Date(`${patch.dob}T00:00:00.000Z`);
          }
        }
      }

      let newPhotoKey: string | undefined;
      if (photo !== undefined && detectedType && storage) {
        newPhotoKey = `profilePic/${userId}/${randomUUID()}.${IMAGE_EXTENSIONS[detectedType]}`;
        try {
          await storage.put({ key: newPhotoKey, body: photo, contentType: detectedType });
        } catch (error) {
          getLogger().error({ err: error, key: newPhotoKey }, 'Profile photo upload failed');
          throw storageUnavailable(error);
        }
        set['profilePhotoKey'] = newPhotoKey;
      }

      let updated: UserDocument;
      try {
        updated = await changeActive(userId, set, unset);
      } catch (error) {
        if (newPhotoKey) {
          await removePhotoBestEffort(newPhotoKey);
        }
        throw error;
      }

      if (newPhotoKey && previousPhotoKey && previousPhotoKey !== newPhotoKey) {
        await removePhotoBestEffort(previousPhotoKey);
      }

      return attachPhotoUrl(updated);
    },

    async setLanguage(userId, language) {
      const updated = await changeActive(userId, { language }, {});
      return attachPhotoUrl(updated);
    },
  };
}
