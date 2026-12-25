import { Schema, type Types } from 'mongoose';
import { createSchema, defineModel, enumField, lockFields, refField } from '@/database/index.js';
import type { OcrExtractedFields, OcrStatus } from '@/services/ocr/ocr-provider.js';
import { DocumentStatus, ReviewReasonCode } from '@/types/enums.js';
import { MAX_REASON_LENGTH } from '../helpers/kyc-status.helper.js';

/** Master catalog entry describing a required or optional driver/vehicle document type. */
export interface DocumentType {
  code: string;
  name: string;
  appliesTo: 'driver' | 'vehicle';
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  isActive: boolean;
  sortOrder: number;
}

/** Hydrated lean or Mongoose document shape for `DocumentType`. */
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

/** Mongoose model for KYC document catalog definitions (`documentTypes`). */
export const DocumentTypeModel = defineModel<DocumentType>('DocumentType', documentTypeSchema);

/** Private object-storage file metadata bound to an uploaded KYC document side. */
export interface StoredFile {
  key: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

/** Malware scan outcome recorded synchronously before persisting object storage keys. */
export interface ScanResult {
  status: 'clean' | 'skipped';
  scanner: string;
  scannedAt: Date;
}

/** Uploaded driver or vehicle KYC document (`driverDocuments`). */
export interface DriverDocument {
  driverId: Types.ObjectId;
  vehicleId?: Types.ObjectId | undefined;
  documentTypeId: Types.ObjectId;
  /** AES-256-GCM ciphertext bound to the driver user ID; omitted from default projections. */
  documentNumberEncrypted?: string | undefined;
  documentNumberLast4?: string | undefined;
  fileFront: StoredFile;
  fileBack?: StoredFile | undefined;
  fileSide?: StoredFile | undefined;
  fileInterior?: StoredFile | undefined;
  vehicleClass?: string | undefined;
  expiryDate?: Date | undefined;
  status: DocumentStatus;
  rejectionReason?: string | undefined;
  rejectionReasonCode?: ReviewReasonCode | undefined;
  reviewedBy?: Types.ObjectId | undefined;
  reviewedAt?: Date | undefined;
  scan: ScanResult;
  ocrStatus?: OcrStatus | undefined;
  ocrProvider?: string | undefined;
  ocrConfidence?: number | undefined;
  ocrExtracted?: OcrExtractedFields | undefined;
  ocrMismatchFlags?: string[] | undefined;
  ocrJobId?: string | undefined;
  ocrProcessedAt?: Date | undefined;
  ocrErrorCode?: string | undefined;
  driverCorrections?: Record<string, string> | undefined;
}

/** Hydrated lean or Mongoose document shape for `DriverDocument`. */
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

/** Mongoose model for uploaded KYC and vehicle documents (`driverDocuments`). */
export const DriverDocumentModel = defineModel<DriverDocument>(
  'DriverDocument',
  driverDocumentSchema,
);
