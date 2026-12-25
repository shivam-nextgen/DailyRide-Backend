import type { ClientSession, Types } from 'mongoose';
import type { WalletDto, WalletService } from '@/modules/wallet/index.js';
import type { PayoutGateway } from '@/services/payments/razorpayx-provider.js';
import type { KycStatus, PayoutStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type {
  DriverPayoutAccountDocument,
  PayoutAccountMethod,
  PayoutAccountVerificationStatus,
} from '../models/payout-account.model.js';
import type { PayoutMethod, PayoutRequestDocument } from '../models/payout.model.js';
import type { UpsertPayoutAccountInput } from '../validations/payouts.validation.js';

/** Minimum driver withdrawal: ₹100.00 (10,000 paise). */
export const MIN_PAYOUT_PAISE = 10_000;
/** Maximum single payout request: ₹1,00,000.00 (10,000,000 paise). */
export const MAX_PAYOUT_PAISE = 10_000_000;

/** Driver payout request DTO returned by withdrawal and admin payout endpoints. */
export interface PayoutDto {
  id: string;
  driverId: string;
  walletId: string;
  amountPaise: number;
  status: PayoutStatus;
  method: PayoutMethod;
  gatewayPayoutId: string | null;
  utr: string | null;
  processedBy: string | null;
  processedAt: string | null;
  remarks: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PayoutView = PayoutDto;

/** Response returned when requesting or replaying a driver payout. */
export interface RequestPayoutResult {
  payout: PayoutDto;
  wallet: WalletDto;
  replayed: boolean;
}

/** Response returned when approving, rejecting, or webhook-updating a payout. */
export interface PayoutActionResult {
  payout: PayoutDto;
  replayed: boolean;
}

/** Persistence port for driver payout requests and outbox notifications. */
export interface PayoutStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  getDriverKycStatus(driverId: string, session?: ClientSession): Promise<KycStatus | null>;
  findById(payoutId: string, session?: ClientSession): Promise<PayoutRequestDocument | null>;
  findByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<PayoutRequestDocument | null>;
  findByGatewayPayoutId(
    gatewayPayoutId: string,
    session?: ClientSession,
  ): Promise<PayoutRequestDocument | null>;
  createPayout(
    doc: {
      _id: Types.ObjectId;
      driverId: Types.ObjectId;
      walletId: Types.ObjectId;
      amountPaise: number;
      method: PayoutMethod;
      idempotencyKey: string;
    },
    session: ClientSession,
  ): Promise<PayoutRequestDocument>;
  transitionIfStatus(input: {
    payoutId: string;
    fromStatuses: readonly PayoutStatus[];
    toStatus: PayoutStatus;
    set?: Record<string, unknown> | undefined;
    session: ClientSession;
  }): Promise<PayoutRequestDocument | null>;
  insertOutboxEventIdempotent(
    input: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
    },
    session: ClientSession,
  ): Promise<void>;
}

/** Dependencies injected into `createPayoutService`. */
export interface PayoutServiceDependencies {
  wallet: WalletService;
  gateway: PayoutGateway;
  store?: PayoutStore;
  clock?: Clock;
}

/** Public driver payout and settlement service contract. */
export interface PayoutService {
  getDriverWallet(driverId: string): Promise<WalletDto>;
  requestPayout(input: {
    driverId: string;
    amountPaise: number;
    method: PayoutMethod;
    idempotencyKey: string;
  }): Promise<RequestPayoutResult>;
  approveAndInitiatePayout(input: {
    payoutId: string;
    adminId: string;
    remarks?: string | undefined;
  }): Promise<PayoutActionResult>;
  rejectPayout(input: {
    payoutId: string;
    adminId: string;
    remarks: string;
  }): Promise<PayoutActionResult>;
  handlePayoutWebhook(input: {
    gatewayPayoutId: string;
    status: 'processed' | 'failed';
    utr?: string | undefined;
    remarks?: string | undefined;
  }): Promise<PayoutActionResult>;
}

/** Masked driver payout destination DTO returned to drivers. */
export interface DriverPayoutAccountDto {
  id: string;
  method: PayoutAccountMethod;
  accountHolderName: string | null;
  accountNumberMasked: string | null;
  ifscCode: string | null;
  upiId: string | null;
  verificationStatus: PayoutAccountVerificationStatus;
  rejectionReason: string | null;
  updatedAt: string;
}

export type DriverPayoutAccountView = DriverPayoutAccountDto;

/** Persistence port for driver payout destination records (`driverPayoutAccounts`). */
export interface PayoutAccountRepository {
  findByDriverId(driverId: string): Promise<DriverPayoutAccountDocument | null>;
  upsertByDriverId(
    driverId: string,
    set: Record<string, unknown>,
    unset: Record<string, 1>,
  ): Promise<DriverPayoutAccountDocument | null>;
}

/** Public service contract for managing a driver's masked payout destination. */
export interface PayoutAccountService {
  get(driverId: string): Promise<DriverPayoutAccountDto | null>;
  upsert(driverId: string, input: UpsertPayoutAccountInput): Promise<DriverPayoutAccountDto>;
}
