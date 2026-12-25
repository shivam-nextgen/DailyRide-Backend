import type { ClientSession } from 'mongoose';
import type {
  Currency,
  UserRole,
  WalletStatus,
  WalletTransactionSource,
  WalletTransactionType,
} from '@/types/enums.js';
import type { WalletReconciliationResult, WalletReferenceType } from '../helpers/ledger.helper.js';
import type { WalletDocument, WalletTransactionDocument } from '../models/wallet.model.js';

/** Wallet snapshot DTO returned by wallet, topup, payout, and booking services. */
export interface WalletDto {
  id: string;
  userId: string;
  ownerRole: UserRole;
  currency: Currency;
  availableBalancePaise: number;
  heldBalancePaise: number;
  lifetimeCreditPaise: number;
  lifetimeDebitPaise: number;
  status: WalletStatus;
  createdAt: string;
  updatedAt: string;
}

/** Immutable wallet ledger entry DTO. */
export interface WalletTransactionDto {
  id: string;
  walletId: string;
  userId: string;
  ownerRole: UserRole;
  type: WalletTransactionType;
  source: WalletTransactionSource;
  amountPaise: number;
  availableAfterPaise: number;
  heldAfterPaise: number;
  referenceType: WalletReferenceType;
  referenceId: string;
  idempotencyKey: string;
  description: string | null;
  createdAt: string;
}

export type WalletView = WalletDto;
export type WalletTransactionView = WalletTransactionDto;

/** Input for recording an atomic, idempotent balance mutation and ledger entry. */
export interface RecordLedgerEntryInput {
  userId: string;
  ownerRole: UserRole;
  type: WalletTransactionType;
  source: WalletTransactionSource;
  amountPaise: number;
  referenceType: WalletReferenceType;
  referenceId: string;
  idempotencyKey: string;
  description?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  session?: ClientSession | undefined;
}

/** Output returned by `WalletService.recordLedgerEntry`. */
export interface RecordLedgerEntryResult {
  wallet: WalletDto;
  entry: WalletTransactionDto;
  replayed: boolean;
}

/** Persistence port for wallet snapshots and append-only ledger entries. */
export interface WalletLedgerStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findWalletByUserId(
    userId: string,
    session?: ClientSession,
    ownerRole?: UserRole,
  ): Promise<WalletDocument | null>;
  createWallet(
    input: { userId: string; ownerRole: UserRole },
    session: ClientSession,
  ): Promise<WalletDocument>;
  applyBalanceDelta(input: {
    walletId: string;
    type: WalletTransactionType;
    amountPaise: number;
    allowedStatuses: readonly WalletStatus[];
    session: ClientSession;
  }): Promise<WalletDocument | null>;
  findTransactionByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<WalletTransactionDocument | null>;
  appendTransaction(
    input: {
      walletId: string;
      userId: string;
      ownerRole: UserRole;
      type: WalletTransactionType;
      source: WalletTransactionSource;
      amountPaise: number;
      availableAfterPaise: number;
      heldAfterPaise: number;
      referenceType: WalletReferenceType;
      referenceId: string;
      idempotencyKey: string;
      description?: string | undefined;
      metadata?: Record<string, unknown> | undefined;
    },
    session: ClientSession,
  ): Promise<WalletTransactionDocument>;
  listTransactions(input: {
    userId: string;
    limit: number;
    beforeCreatedAt?: Date | undefined;
    session?: ClientSession | undefined;
  }): Promise<WalletTransactionDocument[]>;
  listTransactionsForReconciliation(input: {
    walletId: string;
    maxEntries: number;
    session?: ClientSession | undefined;
  }): Promise<WalletTransactionDocument[]>;
}

/** Optional dependencies injected into `createWalletService`. */
export interface WalletServiceDependencies {
  store?: WalletLedgerStore;
}

/** Public wallet ledger service contract. */
export interface WalletService {
  /** Fetches the wallet for `(userId, ownerRole)` or creates one atomically inside a transaction. */
  getOrCreateWallet(input: {
    userId: string;
    ownerRole: UserRole;
    session?: ClientSession | undefined;
  }): Promise<WalletDto>;
  /** Reads a user's wallet snapshot, or `null` if none exists. */
  getWallet(
    userId: string,
    session?: ClientSession,
    ownerRole?: UserRole,
  ): Promise<WalletDto | null>;
  /** Atomically updates wallet balances and writes an append-only ledger entry with idempotency. */
  recordLedgerEntry(input: RecordLedgerEntryInput): Promise<RecordLedgerEntryResult>;
  /** Lists recent wallet ledger entries in reverse chronological order. */
  listTransactions(input: {
    userId: string;
    limit?: number | undefined;
    beforeCreatedAt?: Date | undefined;
    session?: ClientSession | undefined;
  }): Promise<WalletTransactionDto[]>;
  /** Replays stored ledger entries to verify accounting identity and snapshot consistency. */
  reconcileWallet(
    userId: string,
    options?: {
      maxEntries?: number | undefined;
      session?: ClientSession | undefined;
      ownerRole?: UserRole | undefined;
    },
  ): Promise<WalletReconciliationResult>;
}
