import { Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { requireActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { getUserAccount, MIN_DRIVER_AGE } from '@/modules/users/index.js';
import type { KycStatus } from '@/types/enums.js';
import { fullYearsBetween, systemClock, type Clock } from '@/utils/date.js';
import { toDriverProfileDto } from '../helpers/driver-mapper.helper.js';
import {
  allowedPredecessors,
  MAX_REASON_LENGTH,
  REASON_REQUIRED,
} from '../helpers/kyc-status.helper.js';
import type { DriverRepository, DriverService } from '../interfaces/driver.interface.js';
import type { DriverProfileDocument } from '../models/driver.model.js';
import { createDriverRepository } from '../repositories/driver.repository.js';

export { MIN_DRIVER_AGE };

const notRegistered = (): AppError =>
  new AppError('NOT_FOUND', 'You have not registered as a driver yet.');

/**
 * Creates the driver profile and KYC state-machine service.
 * Enforces 18+ driver age verification, idempotent profile registration, and audited transitions.
 */
export function createDriverService(
  deps: { clock?: Clock; repository?: DriverRepository } = {},
): DriverService {
  const clock = deps.clock ?? systemClock;
  const repository = deps.repository ?? createDriverRepository();

  async function activeDriverAccount(userId: string) {
    const account = await getUserAccount(userId);
    if (!account) throw new AppError('UNAUTHORIZED', 'Authentication required');
    if (account.status !== 'active') {
      throw new AppError('FORBIDDEN', 'This account cannot be used.');
    }
    if (!account.roles.includes('driver')) {
      throw new AppError('FORBIDDEN', 'You do not have permission to perform this action');
    }
    return account;
  }

  async function readProfile(userId: string): Promise<DriverProfileDocument> {
    const doc = await repository.findByUserId(userId);
    if (!doc) throw notRegistered();
    return doc;
  }

  return {
    async register(userId) {
      const account = await activeDriverAccount(userId);

      const existing = await repository.findByUserId(userId);
      if (existing) return { profile: toDriverProfileDto(existing), created: false };

      const problems: { path: string; message: string }[] = [];
      if (!account.name) {
        problems.push({ path: 'name', message: 'Add your name before registering' });
      }
      if (!account.dob) {
        problems.push({ path: 'dob', message: 'Add your date of birth before registering' });
      } else if (fullYearsBetween(account.dob, clock.now()) < MIN_DRIVER_AGE) {
        problems.push({
          path: 'dob',
          message: `Drivers must be at least ${String(MIN_DRIVER_AGE)} years old`,
        });
      }
      if (problems.length > 0) {
        throw new AppError('VALIDATION_ERROR', 'Complete your profile to register as a driver.', {
          errors: problems,
        });
      }

      try {
        const created = await repository.createProfile(new Types.ObjectId(userId));
        return {
          profile: toDriverProfileDto(created),
          created: true,
        };
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        return { profile: toDriverProfileDto(await readProfile(userId)), created: false };
      }
    },

    async getProfile(userId) {
      await activeDriverAccount(userId);
      return toDriverProfileDto(await readProfile(userId));
    },

    async getVerificationStatus(userId) {
      await activeDriverAccount(userId);
      const doc = await readProfile(userId);
      return {
        kycStatus: doc.kycStatus,
        rejectionReason: doc.rejectionReason ?? null,
        rejectionReasonCode: doc.rejectionReasonCode ?? null,
        approvedAt: doc.approvedAt ? doc.approvedAt.toISOString() : null,
      };
    },

    async transitionKycStatus({ userId, to, reason, reasonCode, session: outer, onlyFrom }) {
      const actor = requireActor();
      const trimmed = reason?.trim();
      if (REASON_REQUIRED.includes(to)) {
        if (!trimmed) {
          throw new AppError('VALIDATION_ERROR', 'A reason is required.', {
            errors: [
              { path: 'reason', message: `A reason is required to set the status to ${to}` },
            ],
          });
        }
        if (trimmed.length > MAX_REASON_LENGTH) {
          throw new AppError('VALIDATION_ERROR', 'The reason is too long.', {
            errors: [
              { path: 'reason', message: `Use at most ${String(MAX_REASON_LENGTH)} characters` },
            ],
          });
        }
      }
      if (to === 'approved' && actor.type !== 'admin') {
        throw new Error('Only an admin can approve a driver');
      }
      const now = clock.now();
      const driverId = new Types.ObjectId(userId);

      return repository.runInTransaction(async (session) => {
        const set: Record<string, unknown> = { kycStatus: to };
        const unset: Record<string, 1> = {};
        if (to === 'approved') {
          set['approvedBy'] = new Types.ObjectId(actor.id);
          set['approvedAt'] = now;
          unset['rejectionReason'] = 1;
          unset['rejectionReasonCode'] = 1;
        } else if (to === 'pending') {
          unset['rejectionReason'] = 1;
          unset['rejectionReasonCode'] = 1;
        } else if (REASON_REQUIRED.includes(to)) {
          set['rejectionReason'] = trimmed;
          if (reasonCode) set['rejectionReasonCode'] = reasonCode;
          else unset['rejectionReasonCode'] = 1;
        }

        const before = await repository.transitionKycAtomically({
          driverId,
          allowedFrom: allowedPredecessors(to).filter(
            (from) => !onlyFrom || onlyFrom.includes(from),
          ),
          set,
          unset,
          session,
        });

        if (!before) {
          const current: { kycStatus: KycStatus } | null = await repository.findKycStatusOnly(
            driverId,
            session,
          );
          if (!current) throw notRegistered();
          throw new AppError(
            'CONFLICT',
            `A driver whose status is ${current.kycStatus} cannot be moved to ${to}.`,
          );
        }

        await recordAudit(
          {
            action: 'driver.kyc_status_changed',
            entity: 'driver_profile',
            entityId: before._id.toHexString(),
            oldValue: { kycStatus: before.kycStatus },
            newValue: {
              kycStatus: to,
              ...(trimmed ? { reason: trimmed } : {}),
              ...(reasonCode ? { reasonCode } : {}),
            },
          },
          { session },
        );

        const after = await repository.findByIdLean(before._id, session);
        if (!after) throw notRegistered();
        return toDriverProfileDto(after);
      }, outer);
    },
  };
}
