import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { UserForAdmin } from '@/modules/users/index.js';
import type { VehicleDto, VehicleService } from '@/modules/vehicles/index.js';
import type { OcrExtractedFields, OcrStatus } from '@/services/ocr/ocr-provider.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type { ObjectStorage } from '@/services/storage/index.js';
import type { DocumentStatus, KycStatus, ReviewReasonCode, VehicleStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type { DocumentTypeDocument, DriverDocumentRecord } from '../models/document.model.js';
import type { DriverProfileDocument } from '../models/driver.model.js';
import type { DocumentService } from './document.interface.js';
import type {
  DriverProfileDto,
  DriverRepository,
  DriverService,
  OnboardingSummaryService,
} from './driver-onboarding.interface.js';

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
