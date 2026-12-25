import { Schema, type Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';
import type { OcrExtractedFields, OcrStatus } from '../../services/ocr/ocr-provider.js';
import { DocumentStatus, ReviewReasonCode } from '../../types/enums.js';
import { MAX_REASON_LENGTH } from './kyc-status.js';

/**
 * A kind of document that is asked for, for example the driving licence. Master data kept in the database, so
 * the list can change without a deployment. Seeded by `npm run seed:document-types`. Vehicle documents (RC,
 * insurance) are added with the vehicle task (C09).
 */
export interface DocumentType {
  /** Stable name used by the apps and by code, for example DRIVING_LICENCE. Never changes. */
  code: string;
  name: string;
  appliesTo: 'driver' | 'vehicle';
  /** A driver must have a current document of every required type before the review starts. */
  isRequired: boolean;
  /** An expiry date must be given with the upload (and may only be given for such types). */
  hasExpiry: boolean;
  /** A document number is required with the upload. It is stored encrypted. */
  hasNumber: boolean;
  isActive: boolean;
  sortOrder: number;
}

export type DocumentTypeDocument = DocumentType & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const documentTypeSchema = createSchema(
  {
    code: { type: String, required: true, match: /^[A-Z][A-Z0-9_]{1,49}$/ },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
    appliesTo: { type: String, required: true, enum: ['driver', 'vehicle'] },
    isRequired: { type: Boolean, required: true, default: false },
    hasExpiry: { type: Boolean, required: true, default: false },
    hasNumber: { type: Boolean, required: true, default: false },
    isActive: { type: Boolean, required: true, default: true },
    sortOrder: { type: Number, required: true, default: 0, min: 0 },
  },
  { collection: 'documentTypes' },
);
lockFields(documentTypeSchema, ['code', 'appliesTo']);

export const DocumentTypeModel = defineModel<DocumentType>('DocumentType', documentTypeSchema);

/** Where a stored file is and what was checked about it. The key is private and never sent to a client. */
export interface StoredFile {
  key: string;
  /** The type found from the file's own bytes, not the one the client declared. */
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export interface ScanResult {
  /** `skipped` when no scanner is configured. */
  status: 'clean' | 'skipped';
  scanner: string;
  scannedAt: Date;
}

/**
 * One uploaded document of a driver. `driverId` is the driver's user id.
 *
 * At most one document per driver, vehicle and type is "current" (pending or approved), enforced by the unique
 * partial index `driverId_vehicleId_documentTypeId_current_unique`. Rejected and expired documents stay as history. The review
 * (status, reason, reviewer) is changed by the admin review task (C08).
 */
export interface DriverDocument {
  driverId: Types.ObjectId;
  /** Set for a vehicle's document (RC, insurance, PUC, photo). Absent for the driver's own documents. */
  vehicleId?: Types.ObjectId | undefined;
  documentTypeId: Types.ObjectId;
  /** AES-256-GCM, bound to the driver. Excluded from queries unless asked for. */
  documentNumberEncrypted?: string | undefined;
  /** The last four characters, so a person can recognise the document without seeing the number. */
  documentNumberLast4?: string | undefined;
  fileFront: StoredFile;
  fileBack?: StoredFile | undefined;
  /** Optional 3rd & 4th photos (used for vehicle onboarding: side profile & interior). */
  fileSide?: StoredFile | undefined;
  fileInterior?: StoredFile | undefined;
  /** Optional vehicle class for Driving Licence (for example `LMV / MCWG`). */
  vehicleClass?: string | undefined;
  /** UTC midnight of the last valid day. */
  expiryDate?: Date | undefined;
  status: DocumentStatus;
  rejectionReason?: string | undefined;
  rejectionReasonCode?: ReviewReasonCode | undefined;
  reviewedBy?: Types.ObjectId | undefined;
  reviewedAt?: Date | undefined;
  scan: ScanResult;
  /** Asynchronous OCR pipeline metadata (never auto-approves the document). */
  ocrStatus?: OcrStatus | undefined;
  ocrProvider?: string | undefined;
  ocrConfidence?: number | undefined;
  ocrExtracted?: OcrExtractedFields | undefined;
  ocrMismatchFlags?: string[] | undefined;
  ocrJobId?: string | undefined;
  ocrProcessedAt?: Date | undefined;
  ocrErrorCode?: string | undefined;
  /** Optional driver-submitted corrections when OCR extraction is incomplete or mismatched. */
  driverCorrections?: Record<string, string> | undefined;
}

export type DriverDocumentRecord = DriverDocument & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const storedFileSchema = new Schema(
  {
    key: { type: String, required: true },
    contentType: {
      type: String,
      required: true,
      enum: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    },
    sizeBytes: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    sha256: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
  },
  { _id: false, strict: 'throw' },
);

const driverDocumentSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    vehicleId: { ...refField('vehicles', { required: false }), immutable: true },
    documentTypeId: { ...refField('documentTypes'), immutable: true },
    documentNumberEncrypted: { type: String, select: false },
    documentNumberLast4: { type: String, match: /^[A-Z0-9]{1,4}$/ },
    fileFront: { type: storedFileSchema, required: true },
    fileBack: { type: storedFileSchema },
    fileSide: { type: storedFileSchema },
    fileInterior: { type: storedFileSchema },
    vehicleClass: { type: String, trim: true, maxlength: 40 },
    expiryDate: { type: Date },
    status: enumField(DocumentStatus, { default: 'pending' }),
    rejectionReason: { type: String, trim: true, maxlength: MAX_REASON_LENGTH },
    rejectionReasonCode: enumField(ReviewReasonCode, { required: false }),
    reviewedBy: refField('admins', { required: false }),
    reviewedAt: { type: Date },
    scan: {
      type: new Schema(
        {
          status: { type: String, required: true, enum: ['clean', 'skipped'] },
          scanner: { type: String, required: true, maxlength: 50 },
          scannedAt: { type: Date, required: true },
        },
        { _id: false, strict: 'throw' },
      ),
      required: true,
    },
    ocrStatus: {
      type: String,
      enum: ['not_started', 'queued', 'processing', 'completed', 'failed', 'mismatch'],
      default: 'not_started',
    },
    ocrProvider: { type: String, maxlength: 50 },
    ocrConfidence: { type: Number, min: 0, max: 1 },
    ocrExtracted: { type: Schema.Types.Mixed },
    ocrMismatchFlags: { type: [String], default: [] },
    ocrJobId: { type: String, maxlength: 120 },
    ocrProcessedAt: { type: Date },
    ocrErrorCode: { type: String, maxlength: 80 },
    driverCorrections: { type: Schema.Types.Mixed },
  },
  { collection: 'driverDocuments' },
);

// What was uploaded, by whom and for which type, never changes. A new upload is a new document.
lockFields(driverDocumentSchema, [
  'driverId',
  'vehicleId',
  'documentTypeId',
  'fileFront',
  'fileBack',
  'fileSide',
  'fileInterior',
  'vehicleClass',
  'documentNumberEncrypted',
  'documentNumberLast4',
  'expiryDate',
  'scan',
]);

export const DriverDocumentModel = defineModel<DriverDocument>(
  'DriverDocument',
  driverDocumentSchema,
);
