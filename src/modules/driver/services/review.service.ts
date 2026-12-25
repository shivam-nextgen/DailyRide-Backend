import { Types, type ClientSession } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { AppError } from '@/errors/app-error.js';
import { requireActor } from '@/modules/audit/actor.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import {
  getUserForAdmin,
  getUsersForAdmin,
  searchDriverUserIdsForAdmin,
} from '@/modules/users/index.js';
import type { DocumentStatus, KycStatus, VehicleStatus } from '@/types/enums.js';
import { startOfUtcDay, systemClock } from '@/utils/date.js';
import { decryptField } from '@/utils/field-encryption.js';
import { buildPageMeta, toSkipLimit } from '@/utils/pagination.js';
import { reasonText } from '../helpers/review-reasons.helper.js';
import type {
  DocumentDecisionView,
  DocumentScope,
  RejectInput,
  ReviewDocumentView,
  ReviewService,
  ReviewServiceDependencies,
} from '../interfaces/driver.interface.js';
import type { DriverDocumentRecord } from '../models/document.model.js';
import { createDriverRepository } from '../repositories/driver.repository.js';
import { createReviewRepository } from '../repositories/review.repository.js';

const DOCUMENT_LIMIT = 100;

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

  function admin(): string {
    const actor = requireActor();
    if (actor.type !== 'admin') throw new Error('Only an admin can review drivers');
    return actor.id;
  }

  async function documentLinks(doc: DriverDocumentRecord): Promise<{
    front: string;
    back: string | null;
    side: string | null;
    interior: string | null;
  }> {
    const ttl = deps.signedUrlTtlSeconds;
    const [front, back, side, interior] = await Promise.all([
      storage.getSignedUrl(doc.fileFront.key, { ttlSeconds: ttl }),
      doc.fileBack
        ? storage.getSignedUrl(doc.fileBack.key, { ttlSeconds: ttl })
        : Promise.resolve(null),
      doc.fileSide
        ? storage.getSignedUrl(doc.fileSide.key, { ttlSeconds: ttl })
        : Promise.resolve(null),
      doc.fileInterior
        ? storage.getSignedUrl(doc.fileInterior.key, { ttlSeconds: ttl })
        : Promise.resolve(null),
    ]);
    return { front, back, side, interior };
  }

  function readNumber(
    doc: DriverDocumentRecord & { documentNumberEncrypted?: string },
    userId: string,
  ): string | null {
    if (!doc.documentNumberEncrypted) return null;
    try {
      return decryptField(
        encryptionKey,
        doc.documentNumberEncrypted,
        `driverDocuments.documentNumber:${userId}`,
      );
    } catch (error) {
      getLogger().error(
        { err: error, documentId: String(doc._id) },
        'Could not decrypt a document number',
      );
      return null;
    }
  }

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
    const adminId = admin();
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

  async function approvalProblems(
    userId: Types.ObjectId,
    session: ClientSession,
    vehicleId?: Types.ObjectId,
  ): Promise<string[]> {
    const required = await repository.listRequiredActiveTypes(
      vehicleId ? 'vehicle' : 'driver',
      DOCUMENT_LIMIT,
      session,
    );
    const approved = await repository.listApprovedDocumentsForTypes({
      driverId: userId,
      vehicleId: vehicleId ?? null,
      typeIds: required.map((type) => type._id),
      limit: DOCUMENT_LIMIT,
      session,
    });
    const today = startOfUtcDay(clock.now()).getTime();
    const problems: string[] = [];
    for (const type of required) {
      const doc = approved.find((candidate) => candidate.documentTypeId.equals(type._id));
      if (!doc) problems.push(`${type.name} is not approved`);
      else if (doc.expiryDate && doc.expiryDate.getTime() < today) {
        problems.push(`${type.name} has expired`);
      }
    }
    return problems;
  }

  async function reviewDocuments(
    docs: (DriverDocumentRecord & { documentNumberEncrypted?: string })[],
    userId: string,
  ): Promise<ReviewDocumentView[]> {
    const types = await repository.findTypesByIds([
      ...new Set(docs.map((doc) => doc.documentTypeId.toHexString())),
    ]);
    const byId = new Map(types.map((type) => [type._id.toHexString(), type]));
    return Promise.all(
      docs.map(async (doc): Promise<ReviewDocumentView> => {
        const type = byId.get(doc.documentTypeId.toHexString());
        const links = await documentLinks(doc);
        return {
          id: doc._id.toHexString(),
          documentTypeId: doc.documentTypeId.toHexString(),
          documentTypeCode: type?.code ?? 'UNKNOWN',
          documentTypeName: type?.name ?? 'Unknown document',
          status: doc.status,
          rejectionReason: doc.rejectionReason ?? null,
          rejectionReasonCode: doc.rejectionReasonCode ?? null,
          expiryDate: doc.expiryDate ? doc.expiryDate.toISOString().slice(0, 10) : null,
          documentNumber: readNumber(doc, userId),
          vehicleClass: doc.vehicleClass ?? null,
          frontUrl: links.front,
          backUrl: links.back,
          sideUrl: links.side,
          interiorUrl: links.interior,
          urlExpiresInSeconds: deps.signedUrlTtlSeconds,
          scan: { status: doc.scan.status, scanner: doc.scan.scanner },
          ocrStatus: doc.ocrStatus ?? 'not_started',
          ocrProvider: doc.ocrProvider ?? null,
          ocrConfidence: doc.ocrConfidence ?? null,
          ocrExtracted: doc.ocrExtracted ?? null,
          ocrMismatchFlags: doc.ocrMismatchFlags ?? [],
          driverCorrections: doc.driverCorrections ?? null,
          uploadedAt: doc.createdAt.toISOString(),
          reviewedAt: doc.reviewedAt ? doc.reviewedAt.toISOString() : null,
          reviewedBy: doc.reviewedBy ? doc.reviewedBy.toHexString() : null,
        };
      }),
    );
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
      const adminId = admin();
      const driverId = new Types.ObjectId(userId);
      const [profile, user] = await Promise.all([
        repository.findDriverProfile(driverId),
        getUserForAdmin(userId),
      ]);
      if (!profile || !user) throw noDriver();

      const docs = await repository.listReviewDocumentsWithNumber({
        driverId,
        vehicleId: null,
        limit: DOCUMENT_LIMIT,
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

      const documents = await reviewDocuments(docs, userId);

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
      admin();
      const driverId = new Types.ObjectId(userId);
      return repository.runInTransaction(async (session) => {
        const view = await driver.transitionKycStatus({
          userId,
          to: 'approved',
          session,
          onlyFrom: ['pending'],
        });
        const problems = await approvalProblems(driverId, session);
        if (problems.length > 0) {
          throw new AppError('CONFLICT', 'The driver cannot be approved yet.', {
            errors: problems.map((message) => ({ path: 'documents', message })),
          });
        }
        return view;
      });
    },

    rejectDriver(userId, { code, note }) {
      admin();
      return driver.transitionKycStatus({
        userId,
        to: 'rejected',
        reason: reasonText(code, note),
        reasonCode: code,
      });
    },

    suspendDriver(userId, reason) {
      admin();
      return driver.transitionKycStatus({
        userId,
        to: 'suspended',
        reason,
        onlyFrom: ['approved'],
      });
    },

    reactivateDriver(userId) {
      admin();
      return driver.transitionKycStatus({
        userId,
        to: 'approved',
        onlyFrom: ['suspended'],
      });
    },

    async listVehicles({ status, page, search }) {
      admin();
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
      const adminId = admin();
      const vehicle = await vehicles.getForReview(vehicleId);
      if (!vehicle) throw noVehicle();
      const owner = await getUserForAdmin(vehicle.driverId);
      if (!owner) throw noVehicle();
      const docs = await repository.listReviewDocumentsWithNumber({
        driverId: new Types.ObjectId(vehicle.driverId),
        vehicleId: new Types.ObjectId(vehicleId),
        limit: DOCUMENT_LIMIT,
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
      return { vehicle, driver: owner, documents: await reviewDocuments(docs, vehicle.driverId) };
    },

    async approveVehicle(vehicleId, passengerSeats) {
      admin();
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
        const problems = await approvalProblems(
          new Types.ObjectId(vehicle.driverId),
          session,
          new Types.ObjectId(vehicleId),
        );
        if (problems.length > 0) {
          throw new AppError('CONFLICT', 'The vehicle cannot be approved yet.', {
            errors: problems.map((message) => ({ path: 'documents', message })),
          });
        }
        return view;
      });
    },

    async rejectVehicle(vehicleId, { code, note }) {
      admin();
      return vehicles.transitionStatus({
        vehicleId,
        to: 'rejected',
        reason: reasonText(code, note),
        reasonCode: code,
        onlyFrom: ['pending'],
      });
    },

    suspendVehicle(vehicleId, reason) {
      admin();
      return vehicles.transitionStatus({
        vehicleId,
        to: 'suspended',
        reason,
        onlyFrom: ['approved'],
      });
    },

    async reactivateVehicle(vehicleId) {
      admin();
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
