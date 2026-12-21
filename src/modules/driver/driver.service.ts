import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { KycStatus, ReviewReasonCode } from '../../types/enums.js';
import { fullYearsBetween, systemClock, type Clock } from '../../utils/date.js';
import { requireActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import { getUserAccount } from '../users/user.service.js';
import { DriverProfileModel, type DriverProfileDocument } from './driver.model.js';
import { allowedPredecessors, MAX_REASON_LENGTH, REASON_REQUIRED } from './kyc-status.js';

const DUPLICATE_KEY = 11000;

/** The youngest age at which someone can register as a driver. Indian driving licences start at 18. */
export const MIN_DRIVER_AGE = 18;

export interface DriverProfileView {
  id: string;
  kycStatus: KycStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  approvedAt: string | null;
  totalRides: number;
  totalEarningsPaise: number;
  cancellationStrikeCount: number;
  createdAt: string;
}

export interface VerificationStatusView {
  kycStatus: KycStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  approvedAt: string | null;
}

export interface KycTransitionInput {
  /** The driver's user id. */
  userId: string;
  to: KycStatus;
  /** Required for `rejected` and `suspended`. */
  reason?: string | undefined;
  /** The stable code of the reason. Kept with the reason and shown to apps. */
  reasonCode?: ReviewReasonCode | undefined;
  /**
   * Run inside this transaction instead of starting one, so the change commits or rolls back together with
   * the caller's other writes (for example the review of a document).
   */
  session?: ClientSession | undefined;
  /**
   * Only move the driver if the current state is one of these (as well as being a state the arrow allows). A caller
   * that decided from a status it read earlier uses this, so a change made in between is not overridden.
   */
  onlyFrom?: readonly KycStatus[] | undefined;
}

export interface DriverService {
  /** Creates the driver profile, or returns the existing one. Safe to call again and in parallel. */
  register(userId: string): Promise<{ profile: DriverProfileView; created: boolean }>;
  getProfile(userId: string): Promise<DriverProfileView>;
  getVerificationStatus(userId: string): Promise<VerificationStatusView>;
  /**
   * Moves a driver to another review state, along the arrows in kyc-status.ts only. Must run inside
   * `runWithActor` (the change is audited in the same transaction). An approval needs an admin actor.
   * Not reachable from HTTP in this task: the review endpoints (C08) and the document flow (C07) call it.
   */
  transitionKycStatus(input: KycTransitionInput): Promise<DriverProfileView>;
}

function toView(doc: DriverProfileDocument): DriverProfileView {
  return {
    id: doc._id.toHexString(),
    kycStatus: doc.kycStatus,
    rejectionReason: doc.rejectionReason ?? null,
    rejectionReasonCode: doc.rejectionReasonCode ?? null,
    approvedAt: doc.approvedAt ? doc.approvedAt.toISOString() : null,
    totalRides: doc.totalRides,
    totalEarningsPaise: doc.totalEarningsPaise,
    cancellationStrikeCount: doc.cancellationStrikeCount,
    createdAt: doc.createdAt.toISOString(),
  };
}

const notRegistered = (): AppError =>
  new AppError('NOT_FOUND', 'You have not registered as a driver yet.');

export function createDriverService(deps: { clock?: Clock } = {}): DriverService {
  const clock = deps.clock ?? systemClock;

  /** The driver's account, if it may act as a driver right now. */
  async function activeDriverAccount(userId: string) {
    const account = await getUserAccount(userId);
    if (!account) throw new AppError('UNAUTHORIZED', 'Authentication required');
    if (account.status !== 'active')
      throw new AppError('FORBIDDEN', 'This account cannot be used.');
    if (account.role !== 'driver') {
      throw new AppError('FORBIDDEN', 'You do not have permission to perform this action');
    }
    return account;
  }

  async function readProfile(userId: string): Promise<DriverProfileDocument> {
    const doc = (await DriverProfileModel.findOne({
      userId: new Types.ObjectId(userId),
    }).lean()) as unknown as DriverProfileDocument | null;
    if (!doc) throw notRegistered();
    return doc;
  }

  return {
    async register(userId) {
      const account = await activeDriverAccount(userId);

      const existing = (await DriverProfileModel.findOne({
        userId: new Types.ObjectId(userId),
      }).lean()) as unknown as DriverProfileDocument | null;
      if (existing) return { profile: toView(existing), created: false };

      // A new driver needs a name and a date of birth old enough to hold a licence. The user fixes both with
      // PUT /users/me, so each problem is reported as a field error.
      const problems: { path: string; message: string }[] = [];
      if (!account.name)
        problems.push({ path: 'name', message: 'Add your name before registering' });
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
        const created = await DriverProfileModel.create({
          userId: new Types.ObjectId(userId),
          kycStatus: 'incomplete',
          totalRides: 0,
          totalEarningsPaise: 0,
          cancellationStrikeCount: 0,
        });
        return {
          profile: toView(created.toObject() as unknown as DriverProfileDocument),
          created: true,
        };
      } catch (error) {
        if ((error as { code?: number }).code !== DUPLICATE_KEY) throw error;
        // A parallel request registered the driver first. That is the same result as finding it above.
        return { profile: toView(await readProfile(userId)), created: false };
      }
    },

    async getProfile(userId) {
      await activeDriverAccount(userId);
      return toView(await readProfile(userId));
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
        // An approval is a human decision recorded against an admin. Automatic rules can suspend, never approve.
        throw new Error('Only an admin can approve a driver');
      }
      const now = clock.now();
      const driverId = new Types.ObjectId(userId);

      const run = <T>(work: (session: ClientSession) => Promise<T>): Promise<T> =>
        outer ? work(outer) : inTransaction(work);
      return run(async (session) => {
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

        // The state check and the write are one conditional update, so two admins deciding at the same moment
        // cannot both succeed, and nobody can skip a state.
        const before = (await DriverProfileModel.findOneAndUpdate(
          {
            userId: driverId,
            kycStatus: {
              $in: allowedPredecessors(to).filter((from) => !onlyFrom || onlyFrom.includes(from)),
            },
          },
          {
            $set: set,
            ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
          },
          { session, returnDocument: 'before' },
        ).lean()) as unknown as DriverProfileDocument | null;

        if (!before) {
          const current = (await DriverProfileModel.findOne({ userId: driverId })
            .session(session)
            .select('kycStatus')
            .lean()) as { kycStatus: KycStatus } | null;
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

        const after = (await DriverProfileModel.findOne({ _id: before._id })
          .session(session)
          .lean()) as unknown as DriverProfileDocument;
        return toView(after);
      });
    },
  };
}
