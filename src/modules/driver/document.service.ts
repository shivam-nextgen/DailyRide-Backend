import { createHash, randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { MalwareScanner, ScanVerdict } from '../../services/malware-scan.js';
import {
  buildUserStorageFolder,
  StorageError,
  type ObjectStorage,
} from '../../services/storage/index.js';
import type { OcrExtractedFields, OcrStatus } from '../../services/ocr/ocr-provider.js';
import type { DocumentStatus, KycStatus, ReviewReasonCode } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { encryptField } from '../../utils/field-encryption.js';
import {
  detectDocumentType,
  DOCUMENT_EXTENSIONS,
  type AllowedDocumentType,
} from '../../utils/image-type.js';
import { runWithActor } from '../audit/actor.js';
import {
  DocumentTypeModel,
  DriverDocumentModel,
  type DocumentTypeDocument,
  type DriverDocumentRecord,
  type StoredFile,
} from './document.model.js';
import type { UploadDocumentFields } from './document.validation.js';
import type { DriverService } from './driver.service.js';
import { getUserStorageOwner } from '../users/user.service.js';
import type { VehicleService } from '../vehicles/vehicle.service.js';

const DUPLICATE_KEY = 11000;
const SCAN_TIMEOUT_MS = 15_000;
/** A driver has a handful of document types, so this is far above any real list. It only bounds the query. */
const LIST_LIMIT = 100;
const SERVICE_UNAVAILABLE = 'Service temporarily unavailable. Please try again shortly.';

/** The largest file accepted, in bytes. Also the limit enforced while the upload is read. */
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

export interface DocumentTypeView {
  id: string;
  code: string;
  name: string;
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  sortOrder: number;
}

export interface DriverDocumentView {
  id: string;
  documentTypeId: string;
  documentTypeCode: string;
  /** The vehicle this document belongs to. Null for the driver's own documents. */
  vehicleId: string | null;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  /** `YYYY-MM-DD`. */
  expiryDate: string | null;
  /** For example `****1234`. The full number is never returned. */
  documentNumberMasked: string | null;
  vehicleClass: string | null;
  /** Download links that stop working after `urlExpiresInSeconds`. */
  frontUrl: string;
  backUrl: string | null;
  sideUrl: string | null;
  interiorUrl: string | null;
  urlExpiresInSeconds: number;
  uploadedAt: string;
  reviewedAt: string | null;
  ocrStatus?: OcrStatus | undefined;
  ocrProvider?: string | null | undefined;
  ocrConfidence?: number | null | undefined;
  ocrExtracted?: OcrExtractedFields | null | undefined;
  ocrMismatchFlags?: string[] | undefined;
  driverCorrections?: Record<string, string> | null | undefined;
}

export interface DocumentCorrectionInput {
  holder_name?: string | undefined;
  owner_name?: string | undefined;
  dob?: string | undefined;
  expiry_date?: string | undefined;
  plate_number?: string | undefined;
  manufacturer?: string | undefined;
  model?: string | undefined;
  document_number?: string | undefined;
}

export interface UploadDocumentInput {
  userId: string;
  fields: UploadDocumentFields;
  front: Buffer;
  back?: Buffer | undefined;
  side?: Buffer | undefined;
  interior?: Buffer | undefined;
  /** Upload for this vehicle of the driver (RC, insurance, PUC, photo). Without it the document is the driver's. */
  vehicleId?: string | undefined;
}

export interface DocumentService {
  listTypes(userId: string, appliesTo?: 'driver' | 'vehicle'): Promise<DocumentTypeView[]>;
  upload(
    input: UploadDocumentInput,
  ): Promise<{ document: DriverDocumentView; submittedForReview: boolean }>;
  list(userId: string): Promise<DriverDocumentView[]>;
  saveCorrection(
    userId: string,
    documentId: string,
    corrections: DocumentCorrectionInput,
  ): Promise<DriverDocumentView>;
}

export interface DocumentServiceDependencies {
  storage: ObjectStorage;
  scanner: MalwareScanner;
  driver: DriverService;
  vehicles: VehicleService;
  /** DATA_ENCRYPTION_KEY, decoded. */
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  clock?: Clock;
}

const fieldError = (path: string, message: string): AppError =>
  new AppError('VALIDATION_ERROR', message, { errors: [{ path, message }] });

const unavailable = (cause?: unknown): AppError =>
  new AppError('SERVICE_UNAVAILABLE', SERVICE_UNAVAILABLE, {
    retryAfterSeconds: 5,
    ...(cause === undefined ? {} : { cause }),
  });

function toTypeView(type: DocumentTypeDocument): DocumentTypeView {
  return {
    id: type._id.toHexString(),
    code: type.code,
    name: type.name,
    isRequired: type.isRequired,
    hasExpiry: type.hasExpiry,
    hasNumber: type.hasNumber,
    sortOrder: type.sortOrder,
  };
}

export function createDocumentService(deps: DocumentServiceDependencies): DocumentService {
  const { storage, scanner, driver, vehicles, encryptionKey } = deps;
  const clock = deps.clock ?? systemClock;

  async function view(doc: DriverDocumentRecord, code: string): Promise<DriverDocumentView> {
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
    let timer: NodeJS.Timeout | undefined;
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
      // Fail closed: a file that could not be checked is not stored.
      getLogger().error({ err: error, scanner: scanner.name }, 'Malware scan failed');
      throw unavailable(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function removeFiles(keys: readonly string[]): Promise<void> {
    await Promise.all(
      keys.map((key) =>
        storage.delete(key).catch((error: unknown) => {
          // A leftover file is harmless (private, unreferenced), so this must not turn a result into an error.
          getLogger().warn({ err: error, key }, 'Could not remove a stored file');
        }),
      ),
    );
  }

  /** When every required document is present, the driver goes into review. Only from the states a driver may submit from. */
  async function submitIfComplete(userId: string, status: KycStatus): Promise<boolean> {
    if (status !== 'incomplete' && status !== 'rejected') return false;
    const driverId = new Types.ObjectId(userId);
    const required = (await DocumentTypeModel.find({
      appliesTo: 'driver',
      isRequired: true,
      isActive: true,
    })
      .select('_id')
      .lean()) as unknown as { _id: Types.ObjectId }[];
    // At most one current document exists per type, so this is as short as the list of types.
    const current = (await DriverDocumentModel.find({
      driverId,
      vehicleId: null,
      status: { $in: ['pending', 'approved'] },
    })
      .select('documentTypeId')
      .limit(LIST_LIMIT)
      .lean()) as unknown as { documentTypeId: Types.ObjectId }[];
    const present = new Set(current.map((doc) => doc.documentTypeId.toHexString()));
    if (required.length === 0 || !required.every((type) => present.has(type._id.toHexString()))) {
      return false;
    }
    try {
      await runWithActor({ type: 'user', id: userId }, () =>
        // `onlyFrom` makes sure the status did not change to something else (for example a suspension) meanwhile.
        driver.transitionKycStatus({ userId, to: 'pending', onlyFrom: ['incomplete', 'rejected'] }),
      );
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === 'CONFLICT') return false;
      // The upload itself succeeded. The next upload checks again, so this is logged and not shown as a failure.
      getLogger().error({ err: error, userId }, 'Could not submit the driver for review');
      return false;
    }
  }

  /** When every required vehicle document of a vehicle is present, the vehicle goes into review. */
  async function submitVehicleIfComplete(
    userId: string,
    vehicleId: string,
    status: string,
  ): Promise<boolean> {
    if (status !== 'incomplete' && status !== 'rejected') return false;
    const required = (await DocumentTypeModel.find({
      appliesTo: 'vehicle',
      isRequired: true,
      isActive: true,
    })
      .select('_id')
      .lean()) as unknown as { _id: Types.ObjectId }[];
    const current = (await DriverDocumentModel.find({
      driverId: new Types.ObjectId(userId),
      vehicleId: new Types.ObjectId(vehicleId),
      status: { $in: ['pending', 'approved'] },
    })
      .select('documentTypeId')
      .limit(LIST_LIMIT)
      .lean()) as unknown as { documentTypeId: Types.ObjectId }[];
    const present = new Set(current.map((doc) => doc.documentTypeId.toHexString()));
    if (required.length === 0 || !required.every((type) => present.has(type._id.toHexString()))) {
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
      await driver.getVerificationStatus(userId); // the caller must be a registered, active driver
      const types = (await DocumentTypeModel.find({ appliesTo, isActive: true })
        .sort({ sortOrder: 1, code: 1 })
        .limit(LIST_LIMIT)
        .lean()) as unknown as DocumentTypeDocument[];
      return types.map(toTypeView);
    },

    async upload({ userId, fields, front, back, side, interior, vehicleId }) {
      const { kycStatus } = await driver.getVerificationStatus(userId);
      // A vehicle document is for one of the driver's own vehicles (another driver's vehicle is a 404).
      const vehicle = vehicleId ? await vehicles.requireOwned(userId, vehicleId) : undefined;
      const scope = vehicle ? 'vehicle' : 'driver';
      const vehicleKey = vehicle ? new Types.ObjectId(vehicle.id) : null;

      const type = (await DocumentTypeModel.findOne({
        _id: fields.document_type_id,
        appliesTo: scope,
        isActive: true,
      }).lean()) as unknown as DocumentTypeDocument | null;
      if (!type) throw fieldError('document_type_id', 'Unknown document type');

      // The fields that this type needs, and only those.
      if (type.hasExpiry && !fields.expiry_date)
        throw fieldError('expiry_date', 'The expiry date is required');
      if (!type.hasExpiry && fields.expiry_date) {
        throw fieldError('expiry_date', 'This document has no expiry date');
      }
      if (type.hasNumber && !fields.document_number) {
        throw fieldError('document_number', 'The document number is required');
      }
      if (!type.hasNumber && fields.document_number) {
        throw fieldError('document_number', 'This document has no number');
      }

      // What the files really are comes from their bytes. The declared type and file name are ignored.
      const files: { field: string; body: Buffer; contentType: AllowedDocumentType }[] = [];
      for (const [field, body] of [
        ['file_front', front],
        ['file_back', back],
        ['file_side', side],
        ['file_interior', interior],
      ] as const) {
        if (!body) continue;
        const contentType = detectDocumentType(body);
        if (!contentType)
          throw fieldError(field, 'Only JPEG, PNG, WebP images or PDF documents are accepted');
        files.push({ field, body, contentType });
      }

      const driverId = new Types.ObjectId(userId);
      const approved = await DriverDocumentModel.exists({
        driverId,
        vehicleId: vehicleKey,
        documentTypeId: type._id,
        status: 'approved',
      });
      if (approved) {
        throw new AppError(
          'CONFLICT',
          'This document is already approved. Contact support to change it.',
        );
      }

      // Check every file before anything is stored.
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

      // Store the files under `<first5mobile>_<firstName>/...` with UUID filenames (never client filenames).
      const owner = await getUserStorageOwner(userId);
      const userFolder = buildUserStorageFolder(owner?.mobile, owner?.name);
      const stored: StoredFile[] = [];
      const keys: string[] = [];
      const byField = new Map<string, StoredFile>();
      try {
        for (const file of files) {
          const folder = vehicle
            ? `${userFolder}/vehicles/${vehicle.id}`
            : `${userFolder}/kyc`;
          const key = `${folder}/${randomUUID()}.${DOCUMENT_EXTENSIONS[file.contentType]}`;
          await storage.put({ key, body: file.body, contentType: file.contentType });
          keys.push(key);
          const entry: StoredFile = {
            key,
            contentType: file.contentType,
            sizeBytes: file.body.length,
            sha256: createHash('sha256').update(file.body).digest('hex'),
          };
          stored.push(entry);
          byField.set(file.field, entry);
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
      let replacedKeys: string[] = [];
      let created: DriverDocumentRecord;
      try {
        created = await inTransaction(async (session) => {
          // A document that is still waiting for review is replaced by the new one.
          const previous = (await DriverDocumentModel.findOne({
            driverId,
            vehicleId: vehicleKey,
            documentTypeId: type._id,
            status: 'pending',
          })
            .session(session)
            .lean()) as unknown as DriverDocumentRecord | null;
          if (previous) {
            const removed = await DriverDocumentModel.deleteOne(
              { _id: previous._id, status: 'pending' },
              { session },
            );
            // A reviewer decided on it a moment ago: do not replace a decision.
            if (removed.deletedCount !== 1) {
              throw new AppError('CONFLICT', 'This document was just reviewed. Try again.');
            }
            replacedKeys = [
              previous.fileFront.key,
              ...(previous.fileBack ? [previous.fileBack.key] : []),
              ...(previous.fileSide ? [previous.fileSide.key] : []),
              ...(previous.fileInterior ? [previous.fileInterior.key] : []),
            ];
          }
          const [doc] = await DriverDocumentModel.create(
            [
              {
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
            ],
            { session },
          );
          if (!doc) throw new Error('The document was not created');
          return doc.toObject() as unknown as DriverDocumentRecord;
        });
      } catch (error) {
        await removeFiles(keys);
        if ((error as { code?: number }).code === DUPLICATE_KEY) {
          // Two uploads of the same document raced and the other one won.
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
      const docs = (await DriverDocumentModel.find({ driverId: new Types.ObjectId(userId) })
        .sort({ createdAt: -1, _id: -1 })
        .limit(LIST_LIMIT)
        .lean()) as unknown as DriverDocumentRecord[];
      if (docs.length === 0) return [];
      const types = (await DocumentTypeModel.find({
        _id: { $in: [...new Set(docs.map((d) => d.documentTypeId.toHexString()))] },
      }).lean()) as unknown as DocumentTypeDocument[];
      const codes = new Map(types.map((t) => [t._id.toHexString(), t.code]));
      return Promise.all(
        docs.map((doc) => view(doc, codes.get(doc.documentTypeId.toHexString()) ?? 'UNKNOWN')),
      );
    },

    async saveCorrection(userId, documentId, corrections) {
      await driver.getVerificationStatus(userId);
      const doc = (await DriverDocumentModel.findOne({
        _id: documentId,
        driverId: new Types.ObjectId(userId),
      }).lean()) as unknown as DriverDocumentRecord | null;
      if (!doc) {
        throw new AppError('NOT_FOUND', 'Document not found.');
      }
      if (doc.status === 'approved') {
        throw new AppError(
          'CONFLICT',
          'Approved documents cannot be edited. Contact support to change them.',
        );
      }

      const type = (await DocumentTypeModel.findById(doc.documentTypeId)
        .select('code')
        .lean()) as unknown as { code: string } | null;
      const code = type?.code ?? 'UNKNOWN';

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
      // Never retain full Aadhaar number in driver correction payload.
      if (corrections.document_number !== undefined && code !== 'AADHAAR_CARD') {
        sanitized['documentNumber'] = corrections.document_number;
      }

      if (Object.keys(sanitized).length === 0) {
        throw fieldError('body', 'Send at least one allowed field to correct');
      }

      const updated = (await DriverDocumentModel.findOneAndUpdate(
        {
          _id: doc._id,
          driverId: new Types.ObjectId(userId),
          status: { $ne: 'approved' },
        },
        { $set: { driverCorrections: sanitized } },
        { returnDocument: 'after' },
      ).lean()) as unknown as DriverDocumentRecord | null;
      if (!updated) {
        throw new AppError('CONFLICT', 'This document could not be updated.');
      }
      return view(updated, code);
    },
  };
}
