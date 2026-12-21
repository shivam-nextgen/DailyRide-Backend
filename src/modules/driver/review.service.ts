import { Types, type ClientSession } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { ObjectStorage } from '../../services/storage/object-storage.js';
import type { DocumentStatus, KycStatus, ReviewReasonCode } from '../../types/enums.js';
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
import { getUserForAdmin, getUsersForAdmin, type UserForAdmin } from '../users/user.service.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
} from './document.model.js';
import { DriverProfileModel, type DriverProfileDocument } from './driver.model.js';
import type { DriverProfileView, DriverService } from './driver.service.js';
import { reasonText } from './review-reasons.js';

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
  frontUrl: string;
  backUrl: string | null;
  urlExpiresInSeconds: number;
  scan: { status: 'clean' | 'skipped'; scanner: string };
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
}

export interface RejectInput {
  code: ReviewReasonCode;
  note?: string | undefined;
}

export interface ReviewService {
  listDrivers(input: {
    status: KycStatus;
    page: PageQuery;
  }): Promise<{ items: ReviewListItem[]; pagination: PageMeta }>;
  getDriver(userId: string): Promise<ReviewDriverDetail>;
  approveDocument(documentId: string): Promise<DocumentDecisionView>;
  rejectDocument(documentId: string, input: RejectInput): Promise<DocumentDecisionView>;
  approveDriver(userId: string): Promise<DriverProfileView>;
  rejectDriver(userId: string, input: RejectInput): Promise<DriverProfileView>;
}

export interface ReviewServiceDependencies {
  storage: ObjectStorage;
  driver: DriverService;
  /** DATA_ENCRYPTION_KEY, decoded. */
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  clock?: Clock;
}

const noDriver = (): AppError => new AppError('NOT_FOUND', 'Driver not found.');
const noDocument = (): AppError => new AppError('NOT_FOUND', 'Document not found.');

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
  const { storage, driver, encryptionKey } = deps;
  const clock = deps.clock ?? systemClock;

  function admin(): string {
    const actor = requireActor();
    if (actor.type !== 'admin') throw new Error('Only an admin can review drivers');
    return actor.id;
  }

  async function documentLinks(
    doc: DriverDocumentRecord,
  ): Promise<{ front: string; back: string | null }> {
    const ttl = deps.signedUrlTtlSeconds;
    const [front, back] = await Promise.all([
      storage.getSignedUrl(doc.fileFront.key, { ttlSeconds: ttl }),
      doc.fileBack
        ? storage.getSignedUrl(doc.fileBack.key, { ttlSeconds: ttl })
        : Promise.resolve(null),
    ]);
    return { front, back };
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
  ): Promise<DocumentDecisionView> {
    const adminId = admin();
    const now = clock.now();
    const id = new Types.ObjectId(documentId);

    return inTransaction(async (session) => {
      const rejected = decision.to === 'rejected' ? decision.input : undefined;
      const text = rejected ? reasonText(rejected.code, rejected.note) : undefined;
      const filter: Record<string, unknown> = { _id: id, status: 'pending' };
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
        const existing = (await DriverDocumentModel.findById(id)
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
            documentType: type?.code ?? 'UNKNOWN',
            ...(rejected && text ? { reasonCode: rejected.code, reason: text } : {}),
          },
        },
        { session },
      );

      let driverStatus = await currentStatus(before.driverId, session);
      if (decision.to === 'rejected' && driverStatus === 'pending' && rejected && text) {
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
      };
    });
  }

  /** What stands in the way of approving a driver, as readable messages. Empty means nothing. */
  async function approvalProblems(
    userId: Types.ObjectId,
    session: ClientSession,
  ): Promise<string[]> {
    const required = (await DocumentTypeModel.find({
      appliesTo: 'driver',
      isRequired: true,
      isActive: true,
    })
      .session(session)
      .sort({ sortOrder: 1 })
      .limit(DOCUMENT_LIMIT)
      .lean()) as unknown as DocumentTypeDocument[];
    const approved = (await DriverDocumentModel.find({
      driverId: userId,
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

  return {
    async listDrivers({ status, page }) {
      const { skip, limit } = toSkipLimit(page);
      const [profiles, total] = await Promise.all([
        DriverProfileModel.find({ kycStatus: status })
          .sort({ updatedAt: 1, _id: 1 })
          .skip(skip)
          .limit(limit)
          .lean() as unknown as Promise<DriverProfileDocument[]>,
        DriverProfileModel.countDocuments({ kycStatus: status }),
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

      const docs = (await DriverDocumentModel.find({ driverId })
        .select('+documentNumberEncrypted')
        .sort({ createdAt: -1, _id: -1 })
        .limit(DOCUMENT_LIMIT)
        .lean()) as unknown as (DriverDocumentRecord & { documentNumberEncrypted?: string })[];
      const types = (await DocumentTypeModel.find({
        _id: { $in: [...new Set(docs.map((doc) => doc.documentTypeId.toHexString()))] },
      }).lean()) as unknown as DocumentTypeDocument[];
      const byId = new Map(types.map((type) => [type._id.toHexString(), type]));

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

      const documents = await Promise.all(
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
            frontUrl: links.front,
            backUrl: links.back,
            urlExpiresInSeconds: deps.signedUrlTtlSeconds,
            scan: { status: doc.scan.status, scanner: doc.scan.scanner },
            uploadedAt: doc.createdAt.toISOString(),
            reviewedAt: doc.reviewedAt ? doc.reviewedAt.toISOString() : null,
            reviewedBy: doc.reviewedBy ? doc.reviewedBy.toHexString() : null,
          };
        }),
      );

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

    approveDocument: (documentId) => decide(documentId, { to: 'approved' }),

    rejectDocument: (documentId, input) => decide(documentId, { to: 'rejected', input }),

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
  };
}
