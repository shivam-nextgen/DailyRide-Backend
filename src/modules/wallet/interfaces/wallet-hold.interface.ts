import type { ClientSession } from 'mongoose';
import type { WalletHoldStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { WalletHoldDocument } from '../models/wallet-hold.model.js';
import type { WalletDto, WalletService } from './wallet.interface.js';

/** Outcome produced when attempting to release a booking wallet hold. */
export type WalletHoldReleaseOutcome =
  | 'released'
  | 'partially_released'
  | 'replayed'
  | 'already_released'
  | 'not_found'
  | 'not_expired'
  | 'status_mismatch';

/** Wallet hold DTO returned by hold placement, release, and settlement operations. */
export interface WalletHoldDto {
  id: string;
  walletId: string;
  passengerId: string;
  bookingId: string;
  estimatedFarePaise: number;
  releasedPaise: number;
  settledFarePaise: number | null;
  remainingHeldPaise: number;
  status: WalletHoldStatus;
  expiresAt: string | null;
  settledAt: string | null;
  releasedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WalletHoldView = WalletHoldDto;

/** Input for placing an estimated-fare hold on a passenger wallet. */
export interface PlaceWalletHoldInput {
  passengerId: string;
  bookingId: string;
  estimatedFarePaise: number;
  expiresAt?: Date | undefined;
  idempotencyKey?: string | undefined;
  session?: ClientSession | undefined;
}

export interface PlaceWalletHoldResult {
  hold: WalletHoldDto;
  wallet: WalletDto;
  replayed: boolean;
}

/** Input for full or partial release of an active booking wallet hold. */
export interface ReleaseWalletHoldInput {
  bookingId: string;
  /** When omitted, releases the entire remaining held amount. */
  amountPaise?: number | undefined;
  /** Caller-supplied idempotency key for safe retries of partial releases. */
  idempotencyKey?: string | undefined;
  /** When true (expiry jobs), skips holds whose `expiresAt` is missing or still in the future. */
  allowExpiredOnly?: boolean | undefined;
  description?: string | undefined;
  session?: ClientSession | undefined;
}

export interface ReleaseWalletHoldResult {
  outcome: WalletHoldReleaseOutcome;
  releasedAmountPaise: number;
  remainingHeldPaise: number;
  hold: WalletHoldDto | null;
  wallet: WalletDto | null;
  replayed: boolean;
}

export interface ReleaseExpiredWalletHoldsInput {
  bookingIds?: readonly string[] | undefined;
  maxBatchSize?: number | undefined;
  session?: ClientSession | undefined;
}

export interface ReleaseExpiredWalletHoldsResult {
  releasedBookingIds: string[];
  skippedBookingIds: string[];
  failed: { bookingId: string; reason: string }[];
}

/** Input for settling a completed-ride wallet hold and releasing unused remainder. */
export interface SettleWalletHoldInput {
  bookingId: string;
  /** Amount settled from held funds (must be `<= remainingHeldPaise`). */
  settleAmountPaise: number;
  /** When true (default), releases any unused remainder back to available balance. */
  releaseRemainder?: boolean | undefined;
  idempotencyKey?: string | undefined;
  description?: string | undefined;
  session?: ClientSession | undefined;
}

export interface SettleWalletHoldResult {
  settledAmountPaise: number;
  releasedRemainderPaise: number;
  hold: WalletHoldDto;
  wallet: WalletDto;
  replayed: boolean;
}

/** Persistence port for per-booking wallet holds (`walletHolds`). */
export interface WalletHoldStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findByBookingId(bookingId: string, session?: ClientSession): Promise<WalletHoldDocument | null>;
  findExpiredActive(
    now: Date,
    limit: number,
    session?: ClientSession,
  ): Promise<WalletHoldDocument[]>;
  createHold(
    input: {
      walletId: string;
      passengerId: string;
      bookingId: string;
      estimatedFarePaise: number;
      expiresAt?: Date | undefined;
    },
    session: ClientSession,
  ): Promise<WalletHoldDocument>;
  updateReleasedIfUnchanged(input: {
    bookingId: string;
    expectedReleasedPaise: number;
    nextReleasedPaise: number;
    markReleased: boolean;
    releasedAt?: Date | undefined;
    session: ClientSession;
  }): Promise<WalletHoldDocument | null>;
  markSettledIfActive(input: {
    bookingId: string;
    expectedReleasedPaise: number;
    settledFarePaise: number;
    nextReleasedPaise: number;
    settledAt: Date;
    releasedAt?: Date | undefined;
    session: ClientSession;
  }): Promise<WalletHoldDocument | null>;
  markExceptionIfActive(input: {
    bookingId: string;
    session: ClientSession;
  }): Promise<WalletHoldDocument | null>;
}

/** Dependencies injected into `createWalletHoldService`. */
export interface WalletHoldServiceDependencies {
  wallet: WalletService;
  store?: WalletHoldStore;
  clock?: Clock;
}

/** Public service managing per-booking wallet holds coupled with the wallet ledger. */
export interface WalletHoldService {
  getHoldByBookingId(bookingId: string, session?: ClientSession): Promise<WalletHoldDto | null>;
  placeHold(input: PlaceWalletHoldInput): Promise<PlaceWalletHoldResult>;
  releaseHold(input: ReleaseWalletHoldInput): Promise<ReleaseWalletHoldResult>;
  settleHold(input: SettleWalletHoldInput): Promise<SettleWalletHoldResult>;
  markException(input: {
    bookingId: string;
    session?: ClientSession | undefined;
  }): Promise<boolean>;
  releaseExpiredHolds(
    input?: ReleaseExpiredWalletHoldsInput,
  ): Promise<ReleaseExpiredWalletHoldsResult>;
}
