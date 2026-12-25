import { Types, type ClientSession } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { OcrExtractedFields, OcrStatus } from '../../services/ocr/ocr-provider.js';
import type { ObjectStorage } from '../../services/storage/object-storage.js';
import type {
  DocumentStatus,
  KycStatus,
  ReviewReasonCode,
  VehicleStatus,
} from '../../types/enums.js';
import {
  buildPageMeta,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '../../utils/pagination.js';
import { startOfUtcDay, systemClock, type Clock } from '../../utils/date.js';
import { decryptField } from '../../utils/field-encryption.js';
import { requireActor } from '../audit/actor.js';
import { recordAudit } from '../audit/audit.service.js';
import {
  getUserForAdmin,
  getUsersForAdmin,
  searchDriverUserIdsForAdmin,
  type UserForAdmin,
} from '../users/user.service.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
} from './document.model.js';
import { DriverProfileModel, type DriverProfileDocument } from './driver.model.js';
import type { DriverProfileView, DriverService } from './driver.service.js';
import { reasonText } from './review-reasons.js';
import type { VehicleService, VehicleView } from '../vehicles/vehicle.service.js';

/** A driver has a handful of document types, so this is far above any real list. It only bounds the query. */
const DOCUMENT_LIMIT = 100;

export interface ReviewListItem {
  userId: string;
  name: string | null;
  mobile: string | null;
  kycStatus: KycStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  registeredAt: string;
  /** When the status last changed or the driver last uploaded. The list is oldest first. */
  updatedAt: string;
}

export interface ReviewDocumentView {
  id: string;
  documentTypeId: string;
  documentTypeCode: string;
  documentTypeName: string;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  /** `YYYY-MM-DD`. */
  expiryDate: string | null;
  /** The full number, for the reviewer. `null` when the document has none. */
  documentNumber: string | null;
  vehicleClass: string | null;
  frontUrl: string;
  backUrl: string | null;
  sideUrl: string | null;
  interiorUrl: string | null;
  urlExpiresInSeconds: number;
  scan: { status: 'clean' | 'skipped'; scanner: string };
  ocrStatus?: OcrStatus | undefined;
  ocrProvider?: string | null | undefined;
  ocrConfidence?: number | null | undefined;
  ocrExtracted?: OcrExtractedFields | null | undefined;
  ocrMismatchFlags?: string[] | undefined;
  driverCorrections?: Record<string, string> | null | undefined;
  uploadedAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export interface ReviewDriverDetail {
  profile: DriverProfileView & { userId: string };
  user: UserForAdmin;
  documents: ReviewDocumentView[];
}

export interface DocumentDecisionView {
  id: string;
  driverUserId: string;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  reviewedAt: string;
  /** The driver's status after this decision (a rejection can send a driver in review back to `rejected`). */
  driverKycStatus: KycStatus;
  /** Set for a vehicle's document. */
  vehicleId: string | null;
  /** The vehicle's status after this decision, for a vehicle's document. */
  vehicleStatus: VehicleStatus | null;
}

/** Whose document a decision is about: the driver's own, or one of a vehicle. Each needs its own permission. */
export type DocumentScope = 'driver' | 'vehicle';

export interface ReviewVehicleItem extends VehicleView {
  driverId: string;
  driverName: string | null;
  driverMobile: string | null;
}

export interface ReviewVehicleDetail {
  vehicle: VehicleView & { driverId: string; maxPassengerSeats: number; typeIsActive: boolean };
  driver: UserForAdmin;
  documents: ReviewDocumentView[];
}

export interface RejectInput {
  code: ReviewReasonCode;
  note?: string | undefined;
}

export interface ReviewService {
  listDrivers(input: {
    status: KycStatus;
    page: PageQuery;
    search?: string | undefined;
  }): Promise<{ items: ReviewListItem[]; pagination: PageMeta }>;
  getDriver(userId: string): Promise<ReviewDriverDetail>;
  approveDocument(documentId: string): Promise<DocumentDecisionView>;
  rejectDocument(documentId: string, input: RejectInput): Promise<DocumentDecisionView>;
  approveDriver(userId: string): Promise<DriverProfileView>;
  rejectDriver(userId: string, input: RejectInput): Promise<DriverProfileView>;
  suspendDriver(userId: string, reason: string): Promise<DriverProfileView>;
  reactivateDriver(userId: string): Promise<DriverProfileView>;
  listVehicles(input: {
    status: VehicleStatus;
    page: PageQuery;
    search?: string | undefined;
  }): Promise<{
    items: ReviewVehicleItem[];
    pagination: PageMeta;
  }>;
  getVehicle(vehicleId: string): Promise<ReviewVehicleDetail>;
  approveVehicleDocument(documentId: string): Promise<DocumentDecisionView>;
  rejectVehicleDocument(documentId: string, input: RejectInput): Promise<DocumentDecisionView>;
  /** `passengerSeats` is the number the reviewer verified on the registration certificate. */
  approveVehicle(vehicleId: string, passengerSeats: number): Promise<VehicleView>;
  rejectVehicle(vehicleId: string, input: RejectInput): Promise<VehicleView>;
  suspendVehicle(vehicleId: string, reason: string): Promise<VehicleView>;
  reactivateVehicle(vehicleId: string): Promise<VehicleView>;
}

export interface ReviewServiceDependencies {
  storage: ObjectStorage;
  driver: DriverService;
  vehicles: VehicleService;
  /** DATA_ENCRYPTION_KEY, decoded. */
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  clock?: Clock;
}

const noDriver = (): AppError => new AppError('NOT_FOUND', 'Driver not found.');
const noDocument = (): AppError => new AppError('NOT_FOUND', 'Document not found.');
const noVehicle = (): AppError => new AppError('NOT_FOUND', 'Vehicle not found.');

/**
 * The review of drivers by admins. Every function must run inside an audit actor (the `actorContext`
 * middleware sets it from the signed-in admin), and every decision changes data and writes its audit entry in
 * one transaction.
 *
 * - A document is decided once: pending -> approved or rejected. Decided documents are not reopened here.
 * - Rejecting a document while the driver is in review (`pending`) also rejects the driver, with the same reason.
 *   Otherwise the driver would wait for a review that cannot end well, and uploading a replacement would never
 *   put them back in line.
 * - Approving a driver needs every required document approved and not expired. The check and the approval
 *   happen in one transaction, so a document rejected at the same moment cannot slip through.
 */
export function createReviewService(deps: ReviewServiceDependencies): ReviewService {
  const { storage, driver, vehicles, encryptionKey } = deps;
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
      // A value that cannot be read means the key changed or the record was altered. The reviewer still gets the page.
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
    const profile = (await DriverProfileModel.findOne({ userId })
      .session(session)
      .select('kycStatus')
      .lean()) as {
      kycStatus: KycStatus;
    } | null;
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

    return inTransaction(async (session) => {
      const rejected = decision.to === 'rejected' ? decision.input : undefined;
      const text = rejected ? reasonText(rejected.code, rejected.note) : undefined;
      // A driver document is never decided through the vehicle routes (and the reverse): they need other permissions.
      const vehicleFilter = scope === 'vehicle' ? { $ne: null } : null;
      const filter: Record<string, unknown> = {
        _id: id,
        status: 'pending',
        vehicleId: vehicleFilter,
      };
      // A document that expired before it was approved cannot be approved. The last valid day is still valid.
      if (decision.to === 'approved') {
        filter['$or'] = [
          { expiryDate: { $exists: false } },
          { expiryDate: { $gte: startOfUtcDay(now) } },
        ];
      }
      const set: Record<string, unknown> = {
        status: decision.to,
        reviewedBy: new Types.ObjectId(adminId),
        reviewedAt: now,
        ...(rejected && text ? { rejectionReason: text, rejectionReasonCode: rejected.code } : {}),
      };
      const before = (await DriverDocumentModel.findOneAndUpdate(
        filter,
        { $set: set },
        { session, returnDocument: 'before' },
      ).lean()) as unknown as DriverDocumentRecord | null;

      if (!before) {
        const existing = (await DriverDocumentModel.findOne({
          _id: id,
          vehicleId: vehicleFilter,
        })
          .session(session)
          .select('status expiryDate')
          .lean()) as { status: DocumentStatus } | null;
        if (!existing) throw noDocument();
        if (existing.status !== 'pending') {
          throw new AppError(
            'CONFLICT',
            `This document was already reviewed (${existing.status}).`,
          );
        }
        throw new AppError('CONFLICT', 'This document has expired. Reject it instead.');
      }

      const type = (await DocumentTypeModel.findById(before.documentTypeId)
        .session(session)
        .lean()) as unknown as DocumentTypeDocument | null;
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
        // Same idea as for drivers: a vehicle in review with a rejected document is rejected too, so that the
        // replacement upload puts it back in review.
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
        status: decision.to,
        rejectionReason: text ?? null,
        rejectionReasonCode: rejected?.code ?? null,
        reviewedAt: now.toISOString(),
        driverKycStatus: driverStatus ?? 'incomplete',
        vehicleId: before.vehicleId ? before.vehicleId.toHexString() : null,
        vehicleStatus,
      };
    });
  }

  /** What stands in the way of approving a driver, as readable messages. Empty means nothing. */
  async function approvalProblems(
    userId: Types.ObjectId,
    session: ClientSession,
    vehicleId?: Types.ObjectId,
  ): Promise<string[]> {
    const required = (await DocumentTypeModel.find({
      appliesTo: vehicleId ? 'vehicle' : 'driver',
      isRequired: true,
      isActive: true,
    })
      .session(session)
      .sort({ sortOrder: 1 })
      .limit(DOCUMENT_LIMIT)
      .lean()) as unknown as DocumentTypeDocument[];
    const approved = (await DriverDocumentModel.find({
      driverId: userId,
      vehicleId: vehicleId ?? null,
      documentTypeId: { $in: required.map((type) => type._id) },
      status: 'approved',
    })
      .session(session)
      .limit(DOCUMENT_LIMIT)
      .lean()) as unknown as DriverDocumentRecord[];
    const today = startOfUtcDay(clock.now()).getTime();
    const problems: string[] = [];
    for (const type of required) {
      const doc = approved.find((candidate) => candidate.documentTypeId.equals(type._id));
      if (!doc) problems.push(`${type.name} is not approved`);
      else if (doc.expiryDate && doc.expiryDate.getTime() < today)
        problems.push(`${type.name} has expired`);
    }
    return problems;
  }

  /** The reviewer's view of documents: type, links that expire, the full number and the scan result. */
  async function reviewDocuments(
    docs: (DriverDocumentRecord & { documentNumberEncrypted?: string })[],
    userId: string,
  ): Promise<ReviewDocumentView[]> {
    const types = (await DocumentTypeModel.find({
      _id: { $in: [...new Set(docs.map((doc) => doc.documentTypeId.toHexString()))] },
    }).lean()) as unknown as DocumentTypeDocument[];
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
      const [profiles, total] = await Promise.all([
        DriverProfileModel.find(filter)
          .sort({ updatedAt: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<DriverProfileDocument[]>,
        DriverProfileModel.countDocuments(filter),
      ]);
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
      const profile = (await DriverProfileModel.findOne({
        userId: driverId,
      }).lean()) as unknown as DriverProfileDocument | null;
      const user = await getUserForAdmin(userId);
      if (!profile || !user) throw noDriver();

      const docs = (await DriverDocumentModel.find({ driverId, vehicleId: null })
        .select('+documentNumberEncrypted')
        .sort({ createdAt: -1, _id: -1 })
        .limit(DOCUMENT_LIMIT)
        .lean()) as unknown as (DriverDocumentRecord & { documentNumberEncrypted?: string })[];
      // Looking at a driver's identity documents and numbers is recorded: who saw whose, and when.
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
      return inTransaction(async (session) => {
        // The state check and the approval come first (one conditional update). If a required document is not in
        // order the whole transaction is undone, including the approval and its audit entry.
        // Only a driver in review is approved here. Bringing a suspended driver back is a different decision, with
        // its own permission (drivers.manage), and is not part of the KYC review.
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
      const docs = (await DriverDocumentModel.find({
        driverId: new Types.ObjectId(vehicle.driverId),
        vehicleId: new Types.ObjectId(vehicleId),
      })
        .select('+documentNumberEncrypted')
        .sort({ createdAt: -1, _id: -1 })
        .limit(DOCUMENT_LIMIT)
        .lean()) as unknown as (DriverDocumentRecord & { documentNumberEncrypted?: string })[];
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
      return inTransaction(async (session) => {
        const vehicle = await vehicles.getForReview(vehicleId, session);
        if (!vehicle) throw noVehicle();
        // The legal switch: a type that is off (Bike until it is approved) cannot get approved vehicles.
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
        // Approve first (one conditional update on the state), then check the documents. If any is not in order,
        // the whole transaction, approval and audit entry included, is undone.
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
        approvedSeats: vehicle.passengerSeatCapacity ?? vehicle.declaredPassengerSeats,
        onlyFrom: ['suspended'],
      });
    },
  };
}
