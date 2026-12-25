import { randomUUID } from 'node:crypto';
import { getLogger } from '../../config/logger.js';
import { AppError } from '../../errors/app-error.js';
import type { MalwareScanner, ScanVerdict } from '../../services/malware-scan.js';
import { buildUserStorageFolder, type ObjectStorage } from '../../services/storage/index.js';
import type { Gender, Language, UserRole } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { detectImageType, IMAGE_EXTENSIONS } from '../../utils/image-type.js';
import { runWithActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import { effectiveUserRoles, UserModel, type UserDocument } from './user.model.js';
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
  enableRole(userId: string, role: UserRole): Promise<Profile>;
  assertRoleEnabled(userId: string, role: UserRole): Promise<Profile>;
}

export function toProfile(user: UserDocument, profilePhotoUrl: string | null = null): Profile {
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
      if (patch.address !== undefined) {
        if (patch.address === null) unset['address'] = 1;
        else set['address'] = patch.address;
      }
      if (patch.city !== undefined) {
        if (patch.city === null) unset['city'] = 1;
        else set['city'] = patch.city;
      }
      if (patch.pincode !== undefined) {
        if (patch.pincode === null) unset['pincode'] = 1;
        else set['pincode'] = patch.pincode;
      }
      if (patch.emergency_contact !== undefined) {
        if (patch.emergency_contact === null) unset['emergencyContact'] = 1;
        else set['emergencyContact'] = patch.emergency_contact;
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
      let ownerMobile: string | undefined;
      let ownerName: string | undefined;
      if (patch.dob !== undefined || photo !== undefined) {
        // Read immutable primary role and all enabled roles from DB so a client can never bypass age rules.
        const account = (await UserModel.findById(userId)
          .select('role roles status mobile name profilePhotoKey')
          .lean()) as {
          role: UserRole;
          roles?: UserRole[] | undefined;
          status: string;
          mobile?: string | undefined;
          name?: string | undefined;
          profilePhotoKey?: string | undefined;
        } | null;
        if (!account) throw new AppError('UNAUTHORIZED', 'Authentication required');
        if (account.status !== 'active') {
          throw new AppError('FORBIDDEN', 'This account cannot be used.');
        }
        previousPhotoKey = account.profilePhotoKey;
        ownerMobile = account.mobile;
        ownerName = patch.name ?? account.name;

        if (patch.dob !== undefined) {
          const roles = effectiveUserRoles(account);
          const effectiveAgeRole: UserRole = roles.includes('driver') ? 'driver' : account.role;
          if (patch.dob === null) {
            if (effectiveAgeRole === 'driver') {
              throw new AppError('VALIDATION_ERROR', 'Drivers cannot remove their date of birth', {
                errors: [{ path: 'dob', message: 'Drivers cannot remove their date of birth' }],
              });
            }
            unset['dob'] = 1;
          } else {
            assertDobMeetsRoleAge(patch.dob, effectiveAgeRole, clock.now());
            set['dob'] = new Date(`${patch.dob}T00:00:00.000Z`);
          }
        }
      }

      let newPhotoKey: string | undefined;
      if (photo !== undefined && detectedType && storage) {
        const userFolder = buildUserStorageFolder(ownerMobile, ownerName);
        newPhotoKey = `${userFolder}/profilePic/${randomUUID()}.${IMAGE_EXTENSIONS[detectedType]}`;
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

    async enableRole(userId, role) {
      const account = (await UserModel.findById(userId)
        .select('role roles status name dob profilePhotoKey')
        .lean()) as UserDocument | null;
      if (!account) throw new AppError('UNAUTHORIZED', 'Authentication required');
      if (account.status !== 'active') {
        throw new AppError('FORBIDDEN', 'This account cannot be used.');
      }
      if (!account.name || account.name.trim() === '') {
        throw new AppError(
          'VALIDATION_ERROR',
          'Complete your profile before enabling another role.',
          { errors: [{ path: 'name', message: 'Complete your profile first' }] },
        );
      }
      const existingRoles = effectiveUserRoles(account);
      if (existingRoles.includes(role)) {
        return attachPhotoUrl(account);
      }
      if (role === 'driver') {
        if (!account.dob) {
          throw new AppError('VALIDATION_ERROR', 'Date of birth is required to become a driver.', {
            errors: [{ path: 'dob', message: 'Date of birth is required to become a driver' }],
          });
        }
        assertDobMeetsRoleAge(account.dob.toISOString().slice(0, 10), 'driver', clock.now());
      }

      const nextRoles: UserRole[] = [...new Set([...existingRoles, role])];
      const updated = (await UserModel.findOneAndUpdate(
        { _id: userId, status: 'active' },
        { $set: { roles: nextRoles } },
        { returnDocument: 'after' },
      ).lean()) as UserDocument | null;
      if (!updated) throw await explainMissing(userId);

      await runWithActor({ type: 'user', id: userId }, () =>
        recordAudit({
          action: 'user.role_enabled',
          entity: 'user',
          entityId: userId,
          oldValue: { roles: existingRoles },
          newValue: { roles: nextRoles, enabledRole: role },
        }),
      );
      return attachPhotoUrl(updated);
    },

    async assertRoleEnabled(userId, role) {
      const user = (await UserModel.findOne({
        _id: userId,
        status: 'active',
      }).lean()) as UserDocument | null;
      if (!user) throw await explainMissing(userId);
      if (!effectiveUserRoles(user).includes(role)) {
        throw new AppError(
          'ROLE_MISMATCH',
          `Enable ${role} mode from your profile before switching to it.`,
        );
      }
      return attachPhotoUrl(user);
    },
  };
}
