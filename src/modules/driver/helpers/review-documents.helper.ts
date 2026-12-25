import type { ClientSession, Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { requireActor } from '@/modules/audit/index.js';
import type { ObjectStorage } from '@/services/storage/index.js';
import { startOfUtcDay } from '@/utils/date.js';
import { decryptField } from '@/utils/field-encryption.js';
import type { ReviewDocumentView, ReviewRepository } from '../interfaces/driver.interface.js';
import type { DriverDocumentRecord } from '../models/document.model.js';

export const REVIEW_DOCUMENT_LIMIT = 100;

/** Ensures an admin actor is bound in the current request/audit AsyncLocalStorage context. */
export function requireAdminActor(): string {
  const actor = requireActor();
  if (actor.type !== 'admin') throw new Error('Only an admin can review drivers');
  return actor.id;
}

/** Resolves signed view URLs for all populated sides of an uploaded KYC document. */
export async function getDocumentSignedLinks(
  storage: ObjectStorage,
  doc: DriverDocumentRecord,
  ttlSeconds: number,
): Promise<{ front: string; back: string | null; side: string | null; interior: string | null }> {
  const [front, back, side, interior] = await Promise.all([
    storage.getSignedUrl(doc.fileFront.key, { ttlSeconds }),
    doc.fileBack ? storage.getSignedUrl(doc.fileBack.key, { ttlSeconds }) : Promise.resolve(null),
    doc.fileSide ? storage.getSignedUrl(doc.fileSide.key, { ttlSeconds }) : Promise.resolve(null),
    doc.fileInterior
      ? storage.getSignedUrl(doc.fileInterior.key, { ttlSeconds })
      : Promise.resolve(null),
  ]);
  return { front, back, side, interior };
}

/** Decrypts a driver/vehicle document number with the per-user AAD, returning `null` on error. */
export function decryptDocumentNumber(
  encryptionKey: Buffer,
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

/** Maps raw uploaded document records into full admin reviewer views with decrypted numbers and URLs. */
export async function buildReviewDocuments(input: {
  repository: ReviewRepository;
  storage: ObjectStorage;
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  docs: (DriverDocumentRecord & { documentNumberEncrypted?: string })[];
  userId: string;
}): Promise<ReviewDocumentView[]> {
  const { repository, storage, encryptionKey, signedUrlTtlSeconds, docs, userId } = input;
  const types = await repository.findTypesByIds([
    ...new Set(docs.map((doc) => doc.documentTypeId.toHexString())),
  ]);
  const byId = new Map(types.map((type) => [type._id.toHexString(), type]));
  return Promise.all(
    docs.map(async (doc): Promise<ReviewDocumentView> => {
      const type = byId.get(doc.documentTypeId.toHexString());
      const links = await getDocumentSignedLinks(storage, doc, signedUrlTtlSeconds);
      return {
        id: doc._id.toHexString(),
        documentTypeId: doc.documentTypeId.toHexString(),
        documentTypeCode: type?.code ?? 'UNKNOWN',
        documentTypeName: type?.name ?? 'Unknown document',
        status: doc.status,
        rejectionReason: doc.rejectionReason ?? null,
        rejectionReasonCode: doc.rejectionReasonCode ?? null,
        expiryDate: doc.expiryDate ? doc.expiryDate.toISOString().slice(0, 10) : null,
        documentNumber: decryptDocumentNumber(encryptionKey, doc, userId),
        vehicleClass: doc.vehicleClass ?? null,
        frontUrl: links.front,
        backUrl: links.back,
        sideUrl: links.side,
        interiorUrl: links.interior,
        urlExpiresInSeconds: signedUrlTtlSeconds,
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

/** Collects missing or expired required document blockers preventing KYC or vehicle approval. */
export async function collectApprovalProblems(input: {
  repository: ReviewRepository;
  userId: Types.ObjectId;
  now: Date;
  session: ClientSession;
  vehicleId?: Types.ObjectId;
}): Promise<string[]> {
  const { repository, userId, now, session, vehicleId } = input;
  const required = await repository.listRequiredActiveTypes(
    vehicleId ? 'vehicle' : 'driver',
    REVIEW_DOCUMENT_LIMIT,
    session,
  );
  const approved = await repository.listApprovedDocumentsForTypes({
    driverId: userId,
    vehicleId: vehicleId ?? null,
    typeIds: required.map((type) => type._id),
    limit: REVIEW_DOCUMENT_LIMIT,
    session,
  });
  const today = startOfUtcDay(now).getTime();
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
