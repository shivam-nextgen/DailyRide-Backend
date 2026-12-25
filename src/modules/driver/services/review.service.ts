import { Types, type ClientSession } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/index.js';
import {
  getUserForAdmin,
  getUsersForAdmin,
  searchDriverUserIdsForAdmin,
} from '@/modules/users/index.js';
import type { DocumentStatus, KycStatus, VehicleStatus } from '@/types/enums.js';
import { startOfUtcDay, systemClock } from '@/utils/date.js';
import { buildPageMeta, toSkipLimit } from '@/utils/pagination.js';
import {
  buildReviewDocuments,
  collectApprovalProblems,
  requireAdminActor,
  REVIEW_DOCUMENT_LIMIT,
} from '../helpers/review-documents.helper.js';
import { reasonText } from '../helpers/review-reasons.helper.js';
import type {
  DocumentDecisionView,
  DocumentScope,
  RejectInput,
  ReviewService,
  ReviewServiceDependencies,
} from '../interfaces/driver.interface.js';
import { createDriverRepository } from '../repositories/driver.repository.js';
import { createReviewRepository } from '../repositories/review.repository.js';

const noDriver = (): AppError => new AppError('NOT_FOUND', 'Driver not found.');
const noDocument = (): AppError => new AppError('NOT_FOUND', 'Document not found.');
const noVehicle = (): AppError => new AppError('NOT_FOUND', 'Vehicle not found.');

/**
 * Creates the admin KYC and vehicle review service.
 * Every operation executes under an admin audit actor and wraps mutations alongside audit log
 * entries inside atomic MongoDB transactions.
 */
export function createReviewService(deps: ReviewServiceDependencies): ReviewService {
  const { storage, driver, vehicles, encryptionKey } = deps;
  const repository = deps.repository ?? createReviewRepository();
  const driverRepository = deps.driverRepository ?? createDriverRepository();
  const clock = deps.clock ?? systemClock;

  async function currentStatus(
    userId: Types.ObjectId,
    session: ClientSession,
  ): Promise<KycStatus | null> {
    const profile = await driverRepository.findKycStatusOnly(userId, session);
    return profile?.kycStatus ?? null;
  }

  async function decide(
    documentId: string,
    decision: { to: 'approved' } | { to: 'rejected'; input: RejectInput },
    scope: DocumentScope,
  ): Promise<DocumentDecisionView> {
    const adminId = requireAdminActor();
    const now = clock.now();
    const id = new Types.ObjectId(documentId);

    return repository.runInTransaction(async (session) => {
      const rejected = decision.to === 'rejected' ? decision.input : undefined;
      const text = rejected ? reasonText(rejected.code, rejected.note) : undefined;
      const vehicleFilter = scope === 'vehicle' ? { $ne: null } : null;
      const set: Record<string, unknown> = {
        status: decision.to,
        reviewedBy: new Types.ObjectId(adminId),
        reviewedAt: now,
        ...(rejected && text ? { rejectionReason: text, rejectionReasonCode: rejected.code } : {}),
      };
      const before = await repository.findPendingDocumentAndDecide({
        id,
        vehicleFilter,
        minExpiryDate: decision.to === 'approved' ? startOfUtcDay(now) : undefined,
        set,
        session,
      });

      if (!before) {
        const existing = await repository.findDocumentStatus(id, vehicleFilter, session);
        if (!existing) throw noDocument();
        if (existing.status !== 'pending') {
          throw new AppError(
            'CONFLICT',
            `This document was already reviewed (${existing.status}).`,
          );
        }
        throw new AppError('CONFLICT', 'This document has expired. Reject it instead.');
      }

      const type = await repository.findTypeById(before.documentTypeId, session);
      const userId = before.driverId.toHexString();

      await recordAudit(
        {
          action:
            decision.to === 'approved' ? 'driver_document.approved' : 'driver_document.rejected',
          entity: 'driver_document',
          entityId: documentId,
          oldValue: { status: 'pending' },
          newValue: {
            status: decision.to,
            driverId: userId,
            ...(before.vehicleId ? { vehicleId: before.vehicleId.toHexString() } : {}),
            documentType: type?.code ?? 'UNKNOWN',
            ...(rejected && text ? { reasonCode: rejected.code, reason: text } : {}),
          },
        },
        { session },
      );

      let driverStatus = await currentStatus(before.driverId, session);
      let vehicleStatus: VehicleStatus | null = null;
      if (scope === 'vehicle' && before.vehicleId) {
        const vehicleId = before.vehicleId.toHexString();
        vehicleStatus = (await vehicles.getForReview(vehicleId, session))?.status ?? null;
        if (decision.to === 'rejected' && vehicleStatus === 'pending' && rejected && text) {
          const updated = await vehicles.transitionStatus({
            vehicleId,
            to: 'rejected',
            reason: `${type?.name ?? 'Document'}: ${text}`.slice(0, 500),
            reasonCode: rejected.code,
            session,
            onlyFrom: ['pending'],
          });
          vehicleStatus = updated.status;
        }
      } else if (decision.to === 'rejected' && driverStatus === 'pending' && rejected && text) {
        await driver.transitionKycStatus({
          userId,
          to: 'rejected',
          reason: `${type?.name ?? 'Document'}: ${text}`.slice(0, 500),
          reasonCode: rejected.code,
          session,
          onlyFrom: ['pending'],
        });
        driverStatus = 'rejected';
      }

      return {
        id: documentId,
        driverUserId: userId,
        status: decision.to as DocumentStatus,
        rejectionReason: text ?? null,
        rejectionReasonCode: rejected?.code ?? null,
        reviewedAt: now.toISOString(),
        driverKycStatus: driverStatus ?? 'incomplete',
        vehicleId: before.vehicleId ? before.vehicleId.toHexString() : null,
        vehicleStatus,
      };
    });
  }

  return {
    async listDrivers({ status, page, search }) {
      const { skip, limit } = toSkipLimit(page);
      const filter: Record<string, unknown> = { kycStatus: status };
      if (search?.trim()) {
        const matchedIds = await searchDriverUserIdsForAdmin(search);
        if (matchedIds.length === 0) {
          return { items: [], pagination: buildPageMeta(page, 0) };
        }
        filter['userId'] = { $in: matchedIds.map((id) => new Types.ObjectId(id)) };
      }
      const { profiles, total } = await repository.listDriverProfilesForReview({
        filter,
        skip,
        limit,
      });
      const users = await getUsersForAdmin(profiles.map((profile) => profile.userId.toHexString()));
      return {
        items: profiles.map((profile) => {
          const user = users.get(profile.userId.toHexString());
          return {
            userId: profile.userId.toHexString(),
            name: user?.name ?? null,
            mobile: user?.mobile ?? null,
            kycStatus: profile.kycStatus,
            rejectionReason: profile.rejectionReason ?? null,
            rejectionReasonCode: profile.rejectionReasonCode ?? null,
            registeredAt: profile.createdAt.toISOString(),
            updatedAt: profile.updatedAt.toISOString(),
          };
        }),
        pagination: buildPageMeta(page, total),
      };
    },

    async getDriver(userId) {
      const adminId = requireAdminActor();
      const driverId = new Types.ObjectId(userId);
      const [profile, user] = await Promise.all([
        repository.findDriverProfile(driverId),
        getUserForAdmin(userId),
      ]);
      if (!profile || !user) throw noDriver();

      const docs = await repository.listReviewDocumentsWithNumber({
        driverId,
        vehicleId: null,
        limit: REVIEW_DOCUMENT_LIMIT,
      });
      await recordAudit({
        action: 'driver.kyc_viewed',
        entity: 'driver_profile',
        entityId: profile._id.toHexString(),
        newValue: {
          driverId: userId,
          documentIds: docs.map((doc) => doc._id.toHexString()),
          viewedBy: adminId,
        },
      });

      const documents = await buildReviewDocuments({
        repository,
        storage,
        encryptionKey,
        signedUrlTtlSeconds: deps.signedUrlTtlSeconds,
        docs,
        userId,
      });

      return {
        profile: {
          userId,
          id: profile._id.toHexString(),
          kycStatus: profile.kycStatus,
          rejectionReason: profile.rejectionReason ?? null,
          rejectionReasonCode: profile.rejectionReasonCode ?? null,
          approvedAt: profile.approvedAt ? profile.approvedAt.toISOString() : null,
          totalRides: profile.totalRides,
          totalEarningsPaise: profile.totalEarningsPaise,
          cancellationStrikeCount: profile.cancellationStrikeCount,
          createdAt: profile.createdAt.toISOString(),
        },
        user,
        documents,
      };
    },

    approveDocument: (documentId) => decide(documentId, { to: 'approved' }, 'driver'),

    rejectDocument: (documentId, input) => decide(documentId, { to: 'rejected', input }, 'driver'),

    approveVehicleDocument: (documentId) => decide(documentId, { to: 'approved' }, 'vehicle'),

    rejectVehicleDocument: (documentId, input) =>
      decide(documentId, { to: 'rejected', input }, 'vehicle'),

    async approveDriver(userId) {
      requireAdminActor();
      const driverId = new Types.ObjectId(userId);
      return repository.runInTransaction(async (session) => {
        const view = await driver.transitionKycStatus({
          userId,
          to: 'approved',
          session,
          onlyFrom: ['pending'],
        });
        const problems = await collectApprovalProblems({
          repository,
          userId: driverId,
          now: clock.now(),
          session,
        });
        if (problems.length > 0) {
          throw new AppError('CONFLICT', 'The driver cannot be approved yet.', {
            errors: problems.map((message) => ({ path: 'documents', message })),
          });
        }
        return view;
      });
    },

    rejectDriver(userId, { code, note }) {
      requireAdminActor();
      return driver.transitionKycStatus({
        userId,
        to: 'rejected',
        reason: reasonText(code, note),
        reasonCode: code,
      });
    },

    suspendDriver(userId, reason) {
      requireAdminActor();
      return driver.transitionKycStatus({
        userId,
        to: 'suspended',
        reason,
        onlyFrom: ['approved'],
      });
    },

    reactivateDriver(userId) {
      requireAdminActor();
      return driver.transitionKycStatus({
        userId,
        to: 'approved',
        onlyFrom: ['suspended'],
      });
    },

    async listVehicles({ status, page, search }) {
      requireAdminActor();
      const result = await vehicles.listForReview({ status, page, search });
      const owners = await getUsersForAdmin([
        ...new Set(result.items.map((item) => item.driverId)),
      ]);
      return {
        items: result.items.map((item) => ({
          ...item,
          driverName: owners.get(item.driverId)?.name ?? null,
          driverMobile: owners.get(item.driverId)?.mobile ?? null,
        })),
        pagination: result.pagination,
      };
    },

    async getVehicle(vehicleId) {
      const adminId = requireAdminActor();
      const vehicle = await vehicles.getForReview(vehicleId);
      if (!vehicle) throw noVehicle();
      const owner = await getUserForAdmin(vehicle.driverId);
      if (!owner) throw noVehicle();
      const docs = await repository.listReviewDocumentsWithNumber({
        driverId: new Types.ObjectId(vehicle.driverId),
        vehicleId: new Types.ObjectId(vehicleId),
        limit: REVIEW_DOCUMENT_LIMIT,
      });
      await recordAudit({
        action: 'vehicle.documents_viewed',
        entity: 'vehicle',
        entityId: vehicleId,
        newValue: {
          driverId: vehicle.driverId,
          documentIds: docs.map((doc) => doc._id.toHexString()),
          viewedBy: adminId,
        },
      });
      const documents = await buildReviewDocuments({
        repository,
        storage,
        encryptionKey,
        signedUrlTtlSeconds: deps.signedUrlTtlSeconds,
        docs,
        userId: vehicle.driverId,
      });
      return { vehicle, driver: owner, documents };
    },

    async approveVehicle(vehicleId, passengerSeats) {
      requireAdminActor();
      return repository.runInTransaction(async (session) => {
        const vehicle = await vehicles.getForReview(vehicleId, session);
        if (!vehicle) throw noVehicle();
        if (!vehicle.typeIsActive) {
          throw new AppError(
            'CONFLICT',
            `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled, so the vehicle cannot be approved.`,
          );
        }
        if (passengerSeats > vehicle.maxPassengerSeats) {
          const message =
            vehicle.vehicleTypeCode === 'BIKE'
              ? 'A bike carries exactly one passenger'
              : `This vehicle type allows at most ${String(vehicle.maxPassengerSeats)} passenger seats`;
          throw new AppError('VALIDATION_ERROR', message, {
            errors: [{ path: 'passenger_seats', message }],
          });
        }
        const view = await vehicles.transitionStatus({
          vehicleId,
          to: 'approved',
          approvedSeats: passengerSeats,
          session,
          onlyFrom: ['pending'],
        });
        const problems = await collectApprovalProblems({
          repository,
          userId: new Types.ObjectId(vehicle.driverId),
          now: clock.now(),
          session,
          vehicleId: new Types.ObjectId(vehicleId),
        });
        if (problems.length > 0) {
          throw new AppError('CONFLICT', 'The vehicle cannot be approved yet.', {
            errors: problems.map((message) => ({ path: 'documents', message })),
          });
        }
        return view;
      });
    },

    async rejectVehicle(vehicleId, { code, note }) {
      requireAdminActor();
      return vehicles.transitionStatus({
        vehicleId,
        to: 'rejected',
        reason: reasonText(code, note),
        reasonCode: code,
        onlyFrom: ['pending'],
      });
    },

    suspendVehicle(vehicleId, reason) {
      requireAdminActor();
      return vehicles.transitionStatus({
        vehicleId,
        to: 'suspended',
        reason,
        onlyFrom: ['approved'],
      });
    },

    async reactivateVehicle(vehicleId) {
      requireAdminActor();
      const vehicle = await vehicles.getForReview(vehicleId);
      if (!vehicle) throw noVehicle();
      if (!vehicle.typeIsActive) {
        throw new AppError(
          'CONFLICT',
          `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled, so the vehicle cannot be reactivated.`,
        );
      }
      return vehicles.transitionStatus({
        vehicleId,
        to: 'approved',
        onlyFrom: ['suspended'],
      });
    },
  };
}
