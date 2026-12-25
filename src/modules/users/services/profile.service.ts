import { randomUUID } from 'node:crypto';
import { getLogger } from '@/config/logger.js';
import { AppError } from '@/errors/app-error.js';
import { runWithActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import type { ScanVerdict } from '@/services/malware-scan.js';
import { buildUserStorageFolder } from '@/services/storage/index.js';
import type { UserRole } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import { detectImageType, IMAGE_EXTENSIONS } from '@/utils/image-type.js';
import { withTimeout } from '@/utils/resilience.js';
import { toProfile } from '../helpers/user-mapper.helper.js';
import type {
  ProfileService,
  ProfileServiceOptions,
  UserDto,
  UserRepository,
} from '../interfaces/users.interface.js';
import { effectiveUserRoles, type UserDocument } from '../models/user.model.js';
import { createUserRepository } from '../repositories/user.repository.js';
import { assertDobMeetsRoleAge } from '../validations/users.validation.js';

/** Hard cap for profile photos (2 MB). Enforced before reading and again in the service. */
export const MAX_PROFILE_PHOTO_BYTES = 2 * 1024 * 1024;
const SCAN_TIMEOUT_MS = 10_000;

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

/** Creates the signed-in user's self-service profile, photo, and dual-role service. */
export function createProfileService(
  options: ProfileServiceOptions = {},
  repository: UserRepository = createUserRepository(),
): ProfileService {
  const clock = options.clock ?? systemClock;
  const { storage, scanner, signedUrlTtlSeconds } = options;

  async function explainMissing(userId: string): Promise<AppError> {
    const user = await repository.findStatusById(userId);
    return user
      ? new AppError('FORBIDDEN', 'This account cannot be used.')
      : new AppError('UNAUTHORIZED', 'Authentication required');
  }

  async function attachPhotoUrl(user: UserDocument): Promise<UserDto> {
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
    try {
      return await withTimeout(
        scanner.scan({ body, contentType }),
        SCAN_TIMEOUT_MS,
        () => new Error('Malware scan timed out'),
      );
    } catch (error) {
      getLogger().error({ err: error, scanner: scanner.name }, 'Profile photo malware scan failed');
      throw storageUnavailable(error);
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

  async function readActive(userId: string): Promise<UserDto> {
    const user = await repository.findActiveById(userId);
    if (!user) throw await explainMissing(userId);
    return attachPhotoUrl(user);
  }

  async function changeActive(
    userId: string,
    set: Record<string, unknown>,
    unset: Record<string, 1>,
  ): Promise<UserDocument> {
    const user = await repository.updateActiveAtomically(userId, set, unset);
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
        const account = await repository.findAccountForProfileUpdate(userId);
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
      const account = await repository.findAccountForRoleEnable(userId);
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
      const updated = await repository.enableAccountRole(userId, nextRoles);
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
      const user = await repository.findActiveById(userId);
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
