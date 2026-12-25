import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { PayoutAccountService } from '@/modules/payouts/index.js';
import type { UserForAdmin } from '@/modules/users/index.js';
import type { VehicleDto, VehicleService } from '@/modules/vehicles/index.js';
import type { MalwareScanner } from '@/services/malware-scan.js';
import type { OcrExtractedFields, OcrStatus } from '@/services/ocr/ocr-provider.js';
import type { ObjectStorage } from '@/services/storage/index.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type { DocumentStatus, KycStatus, ReviewReasonCode, VehicleStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type {
  DocumentType,
  DocumentTypeDocument,
  DriverDocument,
  DriverDocumentRecord,
} from '../models/document.model.js';
import type { DriverProfileDocument } from '../models/driver.model.js';
import type { UploadDocumentFields } from '../validations/driver.validation.js';

/** Public driver profile and telemetry DTO. */
export interface DriverProfileDto {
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

/** Backwards-compatible alias for `DriverProfileDto`. */
export type DriverProfileView = DriverProfileDto;

/** Lightweight KYC verification status DTO returned by `GET /driver/verification-status`. */
export interface VerificationStatusDto {
  kycStatus: KycStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  approvedAt: string | null;
}

/** Backwards-compatible alias for `VerificationStatusDto`. */
export type VerificationStatusView = VerificationStatusDto;

/** Input payload for audited driver KYC status state-machine transitions. */
export interface KycTransitionInput {
  userId: string;
  to: KycStatus;
  reason?: string | undefined;
  reasonCode?: ReviewReasonCode | undefined;
  session?: ClientSession | undefined;
  onlyFrom?: readonly KycStatus[] | undefined;
}

/** Persistence contract for driver profile queries and KYC status transitions. */
export interface DriverRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findByUserId(userId: string): Promise<DriverProfileDocument | null>;
  createProfile(userId: Types.ObjectId): Promise<DriverProfileDocument>;
  transitionKycAtomically(input: {
    driverId: Types.ObjectId;
    allowedFrom: readonly KycStatus[];
    set: Record<string, unknown>;
    unset?: Record<string, 1> | undefined;
    session: ClientSession;
  }): Promise<DriverProfileDocument | null>;
  findKycStatusOnly(
    driverId: Types.ObjectId,
    session?: ClientSession,
  ): Promise<{ kycStatus: KycStatus } | null>;
  findByIdLean(
    profileId: Types.ObjectId,
    session?: ClientSession,
  ): Promise<DriverProfileDocument | null>;
}

/** Domain service managing driver profile registration, KYC status reads, and transitions. */
export interface DriverService {
  register(userId: string): Promise<{ profile: DriverProfileDto; created: boolean }>;
  getProfile(userId: string): Promise<DriverProfileDto>;
  getVerificationStatus(userId: string): Promise<VerificationStatusDto>;
  transitionKycStatus(input: KycTransitionInput): Promise<DriverProfileDto>;
}

/** Driver-visible document type catalog DTO. */
export interface DocumentTypeDto {
  id: string;
  code: string;
  name: string;
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  sortOrder: number;
}

/** Backwards-compatible alias for `DocumentTypeDto`. */
export type DocumentTypeView = DocumentTypeDto;

/** Public uploaded driver/vehicle document DTO with masked number and signed file URLs. */
export interface DriverDocumentDto {
  id: string;
  documentTypeId: string;
  documentTypeCode: string;
  vehicleId: string | null;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  expiryDate: string | null;
  documentNumberMasked: string | null;
  vehicleClass: string | null;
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

/** Backwards-compatible alias for `DriverDocumentDto`. */
export type DriverDocumentView = DriverDocumentDto;

/** Driver-submitted manual correction fields when OCR extraction needs adjustment. */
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

/** Input payload for uploading and scanning a driver or vehicle KYC document. */
export interface UploadDocumentInput {
  userId: string;
  fields: UploadDocumentFields;
  front: Buffer;
  back?: Buffer | undefined;
  side?: Buffer | undefined;
  interior?: Buffer | undefined;
  vehicleId?: string | undefined;
}

/** Service managing KYC document uploads, malware scans, encrypted numbers, and OCR corrections. */
export interface DocumentService {
  listTypes(userId: string, appliesTo?: 'driver' | 'vehicle'): Promise<DocumentTypeDto[]>;
  upload(
    input: UploadDocumentInput,
  ): Promise<{ document: DriverDocumentDto; submittedForReview: boolean }>;
  list(userId: string): Promise<DriverDocumentDto[]>;
  saveCorrection(
    userId: string,
    documentId: string,
    corrections: DocumentCorrectionInput,
  ): Promise<DriverDocumentDto>;
}

/** Dependencies accepted by `createDocumentService`. */
export interface DocumentServiceDependencies {
  storage: ObjectStorage;
  scanner: MalwareScanner;
  driver: DriverService;
  vehicles: VehicleService;
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  repository?: DocumentRepository;
  clock?: Clock;
}

/** Persistence contract for uploaded KYC documents and active document type lookups. */
export interface DocumentRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  listAllActiveTypes(): Promise<DocumentTypeDocument[]>;
  listActiveTypesByScope(appliesTo: 'driver' | 'vehicle'): Promise<DocumentTypeDocument[]>;
  findActiveTypeForUpload(
    typeId: string,
    appliesTo: 'driver' | 'vehicle',
  ): Promise<DocumentTypeDocument | null>;
  existsApprovedDocument(
    driverId: Types.ObjectId,
    vehicleId: Types.ObjectId | null,
    documentTypeId: Types.ObjectId,
  ): Promise<boolean>;
  replacePendingDocumentTransactionally(input: {
    driverId: Types.ObjectId;
    vehicleId: Types.ObjectId | null;
    documentTypeId: Types.ObjectId;
    newDoc: DriverDocument;
  }): Promise<{ created: DriverDocumentRecord; replacedKeys: string[] }>;
  listRequiredActiveTypeIds(appliesTo: 'driver' | 'vehicle'): Promise<Types.ObjectId[]>;
  listCurrentDocumentTypeIds(
    driverId: Types.ObjectId,
    vehicleId: Types.ObjectId | null,
  ): Promise<Types.ObjectId[]>;
  listByDriver(driverId: Types.ObjectId, limit: number): Promise<DriverDocumentRecord[]>;
  findTypesByIds(ids: readonly string[]): Promise<DocumentTypeDocument[]>;
  findByIdAndDriver(
    documentId: string,
    driverId: Types.ObjectId,
  ): Promise<DriverDocumentRecord | null>;
  findTypeCodeById(typeId: Types.ObjectId): Promise<string>;
  saveCorrectionsIfEditable(
    docId: Types.ObjectId,
    driverId: Types.ObjectId,
    sanitized: Record<string, string>,
  ): Promise<DriverDocumentRecord | null>;
}

/** Admin DTO representing a configurable document type definition. */
export interface AdminDocumentTypeDto {
  id: string;
  code: string;
  name: string;
  appliesTo: 'driver' | 'vehicle';
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  isActive: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

/** Result summary of default document type seeding. */
export interface SeedDocumentTypesResult {
  created: string[];
  existing: string[];
}

/** Persistence contract for admin CRUD and seeding of `documentTypes`. */
export interface DocumentTypeRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  upsertDefaultType(type: DocumentType): Promise<boolean>;
  list(filter: Record<string, unknown>, limit: number): Promise<DocumentTypeDocument[]>;
  create(doc: DocumentType, session: ClientSession): Promise<DocumentTypeDocument>;
  findByIdLean(id: string, session?: ClientSession): Promise<DocumentTypeDocument | null>;
  updateById(
    id: string,
    set: Record<string, unknown>,
    session: ClientSession,
  ): Promise<DocumentTypeDocument | null>;
}

/** Checklist status item returned inside `OnboardingSummary`. */
export interface OnboardingDocumentItem {
  id: string;
  code: string;
  name: string;
  appliesTo: 'driver' | 'vehicle';
  isRequired: boolean;
  hasExpiry: boolean;
  hasNumber: boolean;
  status: DocumentStatus | 'not_uploaded';
}

/** Unified KYC onboarding step checklist computed dynamically from live DB requirements. */
export interface OnboardingSummary {
  kycStatus: KycStatus | 'not_started';
  driverSelfieStatus: DocumentStatus | 'not_uploaded';
  steps: {
    personalInfo: boolean;
    selfie: boolean;
    driverDocuments: boolean;
    vehicleRegistered: boolean;
    vehicleDocuments: boolean;
    payoutAccount: boolean;
  };
  completedSteps: number;
  totalSteps: number;
  driverDocuments: OnboardingDocumentItem[];
  vehicles: {
    id: string;
    vehicleTypeCode: string;
    plateNumber: string;
    status: VehicleStatus;
    documents: OnboardingDocumentItem[];
  }[];
  payoutAccountSaved: boolean;
}

/** Service computing a driver's live onboarding checklist summary. */
export interface OnboardingSummaryService {
  getSummary(userId: string): Promise<OnboardingSummary>;
}

/** Dependencies accepted by `createOnboardingSummaryService`. */
export interface OnboardingSummaryDependencies {
  payoutAccounts: PayoutAccountService;
  vehicles?: Pick<VehicleService, 'list'>;
  drivers?: DriverRepository;
  documents?: DocumentRepository;
}

/** Driver row shown in the admin KYC review queue. */
export interface ReviewListItem {
  userId: string;
  name: string | null;
  mobile: string | null;
  kycStatus: KycStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  registeredAt: string;
  updatedAt: string;
}

/** Full reviewer view of a single uploaded document including unmasked number and signed URLs. */
export interface ReviewDocumentView {
  id: string;
  documentTypeId: string;
  documentTypeCode: string;
  documentTypeName: string;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  expiryDate: string | null;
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

/** Detailed driver inspection payload for admin review. */
export interface ReviewDriverDetail {
  profile: DriverProfileDto & { userId: string };
  user: UserForAdmin;
  documents: ReviewDocumentView[];
}

/** Result returned when an admin approves or rejects a driver/vehicle document. */
export interface DocumentDecisionView {
  id: string;
  driverUserId: string;
  status: DocumentStatus;
  rejectionReason: string | null;
  rejectionReasonCode: ReviewReasonCode | null;
  reviewedAt: string;
  driverKycStatus: KycStatus;
  vehicleId: string | null;
  vehicleStatus: VehicleStatus | null;
}

/** Target scope for document review decisions. */
export type DocumentScope = 'driver' | 'vehicle';

/** Vehicle row shown in the admin vehicle review queue. */
export interface ReviewVehicleItem extends VehicleDto {
  driverId: string;
  driverName: string | null;
  driverMobile: string | null;
}

/** Detailed vehicle inspection payload for admin review. */
export interface ReviewVehicleDetail {
  vehicle: VehicleDto & { driverId: string; maxPassengerSeats: number; typeIsActive: boolean };
  driver: UserForAdmin;
  documents: ReviewDocumentView[];
}

/** Rejection payload combining reason code and optional reviewer note. */
export interface RejectInput {
  code: ReviewReasonCode;
  note?: string | undefined;
}

/** Persistence contract for admin KYC & vehicle review operations. */
export interface ReviewRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  findPendingDocumentAndDecide(input: {
    id: Types.ObjectId;
    vehicleFilter: { $ne: null } | null;
    minExpiryDate?: Date | undefined;
    set: Record<string, unknown>;
    session: ClientSession;
  }): Promise<DriverDocumentRecord | null>;
  findDocumentStatus(
    id: Types.ObjectId,
    vehicleFilter: { $ne: null } | null,
    session: ClientSession,
  ): Promise<{ status: DocumentStatus } | null>;
  findTypeById(
    typeId: Types.ObjectId,
    session?: ClientSession,
  ): Promise<DocumentTypeDocument | null>;
  findTypesByIds(ids: readonly string[]): Promise<DocumentTypeDocument[]>;
  listRequiredActiveTypes(
    appliesTo: 'driver' | 'vehicle',
    limit: number,
    session: ClientSession,
  ): Promise<DocumentTypeDocument[]>;
  listApprovedDocumentsForTypes(input: {
    driverId: Types.ObjectId;
    vehicleId: Types.ObjectId | null;
    typeIds: readonly Types.ObjectId[];
    limit: number;
    session: ClientSession;
  }): Promise<DriverDocumentRecord[]>;
  listDriverProfilesForReview(input: {
    filter: Record<string, unknown>;
    skip: number;
    limit: number;
  }): Promise<{ profiles: DriverProfileDocument[]; total: number }>;
  findDriverProfile(userId: Types.ObjectId): Promise<DriverProfileDocument | null>;
  listReviewDocumentsWithNumber(input: {
    driverId: Types.ObjectId;
    vehicleId: Types.ObjectId | null;
    limit: number;
  }): Promise<(DriverDocumentRecord & { documentNumberEncrypted?: string })[]>;
}

/** Admin service orchestrating driver KYC and vehicle review approvals, rejections, and suspensions. */
export interface ReviewService {
  listDrivers(input: {
    status: KycStatus;
    page: PageQuery;
    search?: string | undefined;
  }): Promise<{ items: ReviewListItem[]; pagination: PageMeta }>;
  getDriver(userId: string): Promise<ReviewDriverDetail>;
  approveDocument(documentId: string): Promise<DocumentDecisionView>;
  rejectDocument(documentId: string, input: RejectInput): Promise<DocumentDecisionView>;
  approveDriver(userId: string): Promise<DriverProfileDto>;
  rejectDriver(userId: string, input: RejectInput): Promise<DriverProfileDto>;
  suspendDriver(userId: string, reason: string): Promise<DriverProfileDto>;
  reactivateDriver(userId: string): Promise<DriverProfileDto>;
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
  approveVehicle(vehicleId: string, passengerSeats: number): Promise<VehicleDto>;
  rejectVehicle(vehicleId: string, input: RejectInput): Promise<VehicleDto>;
  suspendVehicle(vehicleId: string, reason: string): Promise<VehicleDto>;
  reactivateVehicle(vehicleId: string): Promise<VehicleDto>;
}

/** Dependencies accepted by `createReviewService`. */
export interface ReviewServiceDependencies {
  storage: ObjectStorage;
  driver: DriverService;
  vehicles: VehicleService;
  encryptionKey: Buffer;
  signedUrlTtlSeconds: number;
  repository?: ReviewRepository;
  driverRepository?: DriverRepository;
  clock?: Clock;
}

/** Dependencies accepted by `createDriverRouter` and `createDriverController`. */
export interface DriverRouterDependencies {
  driver: DriverService;
  onboarding?: OnboardingSummaryService;
  authenticate: RequestHandler;
}

/** Dependencies accepted by `createDriverDocumentsRouter` and `createDriverDocumentsController`. */
export interface DriverDocumentsRouterDependencies {
  documents: DocumentService;
  authenticate: RequestHandler;
  limiter: RateLimiter;
  uploadsPerHour: number;
}

/** Dependencies accepted by `createDriverReviewRouter` and `createDriverReviewController`. */
export interface DriverReviewRouterDependencies {
  review: ReviewService;
  authenticateAdmin: RequestHandler;
}
