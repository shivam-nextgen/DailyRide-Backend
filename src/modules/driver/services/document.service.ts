import { createHash, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { getLogger } from '@/config/logger.js';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { runWithActor } from '@/modules/audit/actor.js';
import { getUserStorageOwner } from '@/modules/users/index.js';
import type { ScanVerdict } from '@/services/malware-scan.js';
import { buildUserStorageFolder, StorageError } from '@/services/storage/index.js';
import type { KycStatus } from '@/types/enums.js';
import { systemClock } from '@/utils/date.js';
import { encryptField } from '@/utils/field-encryption.js';
import {
  detectDocumentType,
  DOCUMENT_EXTENSIONS,
  type AllowedDocumentType,
} from '@/utils/image-type.js';
import { withTimeout } from '@/utils/resilience.js';
import { toDocumentTypeDto } from '../helpers/driver-mapper.helper.js';
import type {
  DocumentService,
  DocumentServiceDependencies,
  DriverDocumentDto,
} from '../interfaces/driver.interface.js';
import type { DriverDocumentRecord, StoredFile } from '../models/document.model.js';
import { createDocumentRepository } from '../repositories/document.repository.js';

const SCAN_TIMEOUT_MS = 15_000;
const LIST_LIMIT = 100;
const SERVICE_UNAVAILABLE = 'Service temporarily unavailable. Please try again shortly.';

/** Maximum allowed size per uploaded KYC or vehicle document file (5 MB). */
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const fieldError = (path: string, message: string): AppError =>
  new AppError('VALIDATION_ERROR', message, { errors: [{ path, message }] });

const unavailable = (cause?: unknown): AppError =>
  new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE, {
    retryAfterSeconds: 5,
    ...(cause === undefined ? {} : { cause }),
  });

/**
 * Creates the KYC document service handling file magic-byte detection, malware scanning,
 * private object-storage upload, field-level document-number encryption, and automatic review
 * submission once all required driver or vehicle documents are uploaded.
 */
export function createDocumentService(deps: DocumentServiceDependencies): DocumentService {
  const { storage, scanner, driver, vehicles, encryptionKey } = deps;
  const repository = deps.repository ?? createDocumentRepository();
  const clock = deps.clock ?? systemClock;

  async function view(doc: DriverDocumentRecord, code: string): Promise<DriverDocumentDto> {
    const ttl = deps.signedUrlTtlSeconds;
    const [frontUrl, backUrl, sideUrl, interiorUrl] = await Promise.all([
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
    return {
      id: doc._id.toHexString(),
      documentTypeId: doc.documentTypeId.toHexString(),
      documentTypeCode: code,
      vehicleId: doc.vehicleId ? doc.vehicleId.toHexString() : null,
      status: doc.status,
      rejectionReason: doc.rejectionReason ?? null,
      rejectionReasonCode: doc.rejectionReasonCode ?? null,
      expiryDate: doc.expiryDate ? doc.expiryDate.toISOString().slice(0, 10) : null,
      documentNumberMasked: doc.documentNumberLast4 ? `****${doc.documentNumberLast4}` : null,
      vehicleClass: doc.vehicleClass ?? null,
      frontUrl,
      backUrl,
      sideUrl,
      interiorUrl,
      urlExpiresInSeconds: ttl,
      uploadedAt: doc.createdAt.toISOString(),
      reviewedAt: doc.reviewedAt ? doc.reviewedAt.toISOString() : null,
      ocrStatus: doc.ocrStatus ?? 'not_started',
      ocrProvider: doc.ocrProvider ?? null,
      ocrConfidence: doc.ocrConfidence ?? null,
      ocrExtracted: doc.ocrExtracted ?? null,
      ocrMismatchFlags: doc.ocrMismatchFlags ?? [],
      driverCorrections: doc.driverCorrections ?? null,
    };
  }

  async function scan(body: Buffer, contentType: string): Promise<ScanVerdict> {
    try {
      return await withTimeout(
        scanner.scan({ body, contentType }),
        SCAN_TIMEOUT_MS,
        () => new Error('Malware scan timed out'),
      );
    } catch (error) {
      getLogger().error({ err: error, scanner: scanner.name }, 'Malware scan failed');
      throw unavailable(error);
    }
  }

  async function removeFiles(keys: readonly string[]): Promise<void> {
    await Promise.all(
      keys.map((key) =>
        storage.delete(key).catch((error: unknown) => {
          getLogger().warn({ err: error, key }, 'Could not remove a stored file');
        }),
      ),
    );
  }

  async function submitIfComplete(userId: string, status: KycStatus): Promise<boolean> {
    if (status !== 'incomplete' && status !== 'rejected') return false;
    const driverId = new Types.ObjectId(userId);
    const [requiredIds, currentIds] = await Promise.all([
      repository.listRequiredActiveTypeIds('driver'),
      repository.listCurrentDocumentTypeIds(driverId, null),
    ]);
    const present = new Set(currentIds.map((id) => id.toHexString()));
    if (requiredIds.length === 0 || !requiredIds.every((id) => present.has(id.toHexString()))) {
      return false;
    }
    try {
      await runWithActor({ type: 'user', id: userId }, () =>
        driver.transitionKycStatus({ userId, to: 'pending', onlyFrom: ['incomplete', 'rejected'] }),
      );
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === 'CONFLICT') return false;
      getLogger().error({ err: error, userId }, 'Could not submit the driver for review');
      return false;
    }
  }

  async function submitVehicleIfComplete(
    userId: string,
    vehicleId: string,
    status: string,
  ): Promise<boolean> {
    if (status !== 'incomplete' && status !== 'rejected') return false;
    const [requiredIds, currentIds] = await Promise.all([
      repository.listRequiredActiveTypeIds('vehicle'),
      repository.listCurrentDocumentTypeIds(
        new Types.ObjectId(userId),
        new Types.ObjectId(vehicleId),
      ),
    ]);
    const present = new Set(currentIds.map((id) => id.toHexString()));
    if (requiredIds.length === 0 || !requiredIds.every((id) => present.has(id.toHexString()))) {
      return false;
    }
    try {
      await runWithActor({ type: 'user', id: userId }, () =>
        vehicles.transitionStatus({
          vehicleId,
          to: 'pending',
          onlyFrom: ['incomplete', 'rejected'],
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === 'CONFLICT') return false;
      getLogger().error(
        { err: error, userId, vehicleId },
        'Could not submit the vehicle for review',
      );
      return false;
    }
  }

  return {
    async listTypes(userId, appliesTo = 'driver') {
      await driver.getVerificationStatus(userId);
      const types = await repository.listActiveTypesByScope(appliesTo);
      return types.map(toDocumentTypeDto);
    },

    async upload({ userId, fields, front, back, side, interior, vehicleId }) {
      const { kycStatus } = await driver.getVerificationStatus(userId);
      const vehicle = vehicleId ? await vehicles.requireOwned(userId, vehicleId) : undefined;
      const scope = vehicle ? 'vehicle' : 'driver';
      const vehicleKey = vehicle ? new Types.ObjectId(vehicle.id) : null;

      const type = await repository.findActiveTypeForUpload(fields.document_type_id, scope);
      if (!type) throw fieldError('document_type_id', 'Unknown document type');

      if (type.hasExpiry && !fields.expiry_date) {
        throw fieldError('expiry_date', 'The expiry date is required');
      }
      if (!type.hasExpiry && fields.expiry_date) {
        throw fieldError('expiry_date', 'This document has no expiry date');
      }
      if (type.hasNumber && !fields.document_number) {
        throw fieldError('document_number', 'The document number is required');
      }
      if (!type.hasNumber && fields.document_number) {
        throw fieldError('document_number', 'This document has no number');
      }

      const files: { field: string; body: Buffer; contentType: AllowedDocumentType }[] = [];
      for (const [field, body] of [
        ['file_front', front],
        ['file_back', back],
        ['file_side', side],
        ['file_interior', interior],
      ] as const) {
        if (!body) continue;
        const contentType = detectDocumentType(body);
        if (!contentType) {
          throw fieldError(field, 'Only JPEG, PNG, WebP images or PDF documents are accepted');
        }
        files.push({ field, body, contentType });
      }

      const driverId = new Types.ObjectId(userId);
      if (await repository.existsApprovedDocument(driverId, vehicleKey, type._id)) {
        throw new AppError(
          'CONFLICT',
          'This document is already approved. Contact support to change it.',
        );
      }

      const scannerName = scanner.name;
      let scanStatus: 'clean' | 'skipped' = 'skipped';
      for (const file of files) {
        const verdict = await scan(file.body, file.contentType);
        if (verdict.status === 'infected') {
          getLogger().warn(
            { userId, scanner: scannerName, signature: verdict.signature },
            'Upload rejected: malware',
          );
          throw fieldError(file.field, 'The file was rejected by the security check');
        }
        if (verdict.status === 'clean') scanStatus = 'clean';
      }
      const scannedAt = clock.now();

      const owner = await getUserStorageOwner(userId);
      const userFolder = buildUserStorageFolder(owner?.mobile, owner?.name);
      const keys: string[] = [];
      const byField = new Map<string, StoredFile>();
      try {
        for (const file of files) {
          const folder = vehicle ? `${userFolder}/vehicles/${vehicle.id}` : `${userFolder}/kyc`;
          const key = `${folder}/${randomUUID()}.${DOCUMENT_EXTENSIONS[file.contentType]}`;
          await storage.put({ key, body: file.body, contentType: file.contentType });
          keys.push(key);
          byField.set(file.field, {
            key,
            contentType: file.contentType,
            sizeBytes: file.body.length,
            sha256: createHash('sha256').update(file.body).digest('hex'),
          });
        }
      } catch (error) {
        await removeFiles(keys);
        throw error instanceof StorageError ? unavailable(error) : error;
      }

      const fileFront = byField.get('file_front');
      const fileBack = byField.get('file_back');
      const fileSide = byField.get('file_side');
      const fileInterior = byField.get('file_interior');
      if (!fileFront) throw new Error('The front file was not stored');

      let replacedKeys: string[];
      let created: DriverDocumentRecord;
      try {
        const persisted = await repository.replacePendingDocumentTransactionally({
          driverId,
          vehicleId: vehicleKey,
          documentTypeId: type._id,
          newDoc: {
            driverId,
            ...(vehicleKey ? { vehicleId: vehicleKey } : {}),
            documentTypeId: type._id,
            ...(fields.document_number
              ? {
                  documentNumberEncrypted: encryptField(
                    encryptionKey,
                    fields.document_number,
                    `driverDocuments.documentNumber:${userId}`,
                  ),
                  documentNumberLast4: fields.document_number.slice(-4),
                }
              : {}),
            fileFront,
            ...(fileBack ? { fileBack } : {}),
            ...(fileSide ? { fileSide } : {}),
            ...(fileInterior ? { fileInterior } : {}),
            ...(fields.vehicle_class ? { vehicleClass: fields.vehicle_class } : {}),
            ...(fields.expiry_date
              ? { expiryDate: new Date(`${fields.expiry_date}T00:00:00.000Z`) }
              : {}),
            status: 'pending',
            scan: { status: scanStatus, scanner: scannerName, scannedAt },
          },
        });
        created = persisted.created;
        replacedKeys = persisted.replacedKeys;
      } catch (error) {
        await removeFiles(keys);
        if (isDuplicateKeyError(error)) {
          throw new AppError(
            'CONFLICT',
            'Another upload of this document is in progress. Try again.',
          );
        }
        throw error;
      }

      await removeFiles(replacedKeys);
      const submittedForReview = vehicle
        ? await submitVehicleIfComplete(userId, vehicle.id, vehicle.status)
        : await submitIfComplete(userId, kycStatus);
      getLogger().info(
        {
          userId,
          vehicleId: vehicle?.id,
          documentType: type.code,
          replaced: replacedKeys.length > 0,
          submittedForReview,
        },
        'Driver document uploaded',
      );
      return { document: await view(created, type.code), submittedForReview };
    },

    async list(userId) {
      await driver.getVerificationStatus(userId);
      const docs = await repository.listByDriver(new Types.ObjectId(userId), LIST_LIMIT);
      if (docs.length === 0) return [];
      const types = await repository.findTypesByIds([
        ...new Set(docs.map((d) => d.documentTypeId.toHexString())),
      ]);
      const codes = new Map(types.map((t) => [t._id.toHexString(), t.code]));
      return Promise.all(
        docs.map((doc) => view(doc, codes.get(doc.documentTypeId.toHexString()) ?? 'UNKNOWN')),
      );
    },

    async saveCorrection(userId, documentId, corrections) {
      await driver.getVerificationStatus(userId);
      const driverId = new Types.ObjectId(userId);
      const doc = await repository.findByIdAndDriver(documentId, driverId);
      if (!doc) {
        throw new AppError('NOT_FOUND', 'Document not found.');
      }
      if (doc.status === 'approved') {
        throw new AppError(
          'CONFLICT',
          'Approved documents cannot be edited. Contact support to change them.',
        );
      }

      const code = await repository.findTypeCodeById(doc.documentTypeId);
      const sanitized: Record<string, string> = {};
      if (corrections.holder_name !== undefined) sanitized['holderName'] = corrections.holder_name;
      if (corrections.owner_name !== undefined) sanitized['ownerName'] = corrections.owner_name;
      if (corrections.dob !== undefined) sanitized['dob'] = corrections.dob;
      if (corrections.expiry_date !== undefined) sanitized['expiryDate'] = corrections.expiry_date;
      if (corrections.plate_number !== undefined) {
        sanitized['plateNumber'] = corrections.plate_number;
      }
      if (corrections.manufacturer !== undefined) {
        sanitized['manufacturer'] = corrections.manufacturer;
      }
      if (corrections.model !== undefined) sanitized['model'] = corrections.model;
      if (corrections.document_number !== undefined && code !== 'AADHAAR_CARD') {
        sanitized['documentNumber'] = corrections.document_number;
      }

      if (Object.keys(sanitized).length === 0) {
        throw fieldError('body', 'Send at least one allowed field to correct');
      }

      const updated = await repository.saveCorrectionsIfEditable(doc._id, driverId, sanitized);
      if (!updated) {
        throw new AppError('CONFLICT', 'This document could not be updated.');
      }
      return view(updated, code);
    },
  };
}
