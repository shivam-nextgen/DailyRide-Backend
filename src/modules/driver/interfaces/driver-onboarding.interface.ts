import type { ClientSession, Types } from 'mongoose';
import type { PayoutAccountService } from '@/modules/payouts/index.js';
import type { VehicleService } from '@/modules/vehicles/index.js';
import type { DocumentStatus, KycStatus, ReviewReasonCode, VehicleStatus } from '@/types/enums.js';
import type { DriverProfileDocument } from '../models/driver.model.js';
import type { DocumentRepository } from './document.interface.js';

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
