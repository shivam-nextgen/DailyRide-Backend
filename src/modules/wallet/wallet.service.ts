import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type {
  Currency,
  UserRole,
  WalletStatus,
  WalletTransactionSource,
  WalletTransactionType,
} from '../../types/enums.js';
import { paise } from '../../utils/money.js';
import {
  computeLedgerDelta,
  reconcileWalletLedger,
  type WalletBalances,
  type WalletReconciliationResult,
  type WalletReferenceType,
} from './ledger.js';
import {
  WalletModel,
  WalletTransactionModel,
  type WalletDocument,
  type WalletTransactionDocument,
} from './wallet.model.js';

const DUPLICATE_KEY = 11000;
export const DEFAULT_TX_LIST_LIMIT = 20;
export const MAX_TX_LIST_LIMIT = 100;
export const DEFAULT_RECONCILE_MAX_ENTRIES = 10_000;

export interface WalletView {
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

export interface WalletTransactionView {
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

export interface RecordLedgerEntryResult {
  wallet: WalletView;
  entry: WalletTransactionView;
  replayed: boolean;
}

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

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function assertIdempotencyKey(raw: string): string {
  const key = raw.trim();
  if (key.length === 0 || key.length > 128) {
    throw new AppError('VALIDATION_ERROR', 'idempotencyKey must be between 1 and 128 characters');
  }
  return key;
}

function allowedStatusesFor(type: WalletTransactionType): readonly WalletStatus[] {
  // Releases and settlements may complete on a frozen wallet so existing rides are never stranded.
  if (type === 'release' || type === 'settlement') return ['active', 'frozen'];
  return ['active'];
}

function deltaUpdateFor(
  type: WalletTransactionType,
  amountPaise: number,
): { guard: Record<string, unknown>; inc: Record<string, number> } {
  switch (type) {
    case 'credit':
      return {
        guard: {},
        inc: { availableBalancePaise: amountPaise, lifetimeCreditPaise: amountPaise },
      };
    case 'debit':
      return {
        guard: { availableBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: -amountPaise, lifetimeDebitPaise: amountPaise },
      };
    case 'hold':
      return {
        guard: { availableBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: -amountPaise, heldBalancePaise: amountPaise },
      };
    case 'release':
      return {
        guard: { heldBalancePaise: { $gte: amountPaise } },
        inc: { availableBalancePaise: amountPaise, heldBalancePaise: -amountPaise },
      };
    case 'settlement':
      return {
        guard: { heldBalancePaise: { $gte: amountPaise } },
        inc: { heldBalancePaise: -amountPaise, lifetimeDebitPaise: amountPaise },
      };
  }
}

function toWalletView(doc: WalletDocument): WalletView {
  return {
    id: doc._id.toHexString(),
    userId: doc.userId.toHexString(),
    ownerRole: doc.ownerRole,
    currency: doc.currency,
    availableBalancePaise: doc.availableBalancePaise,
    heldBalancePaise: doc.heldBalancePaise,
    lifetimeCreditPaise: doc.lifetimeCreditPaise,
    lifetimeDebitPaise: doc.lifetimeDebitPaise,
    status: doc.status,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function toTransactionView(doc: WalletTransactionDocument): WalletTransactionView {
  return {
    id: doc._id.toHexString(),
    walletId: doc.walletId.toHexString(),
    userId: doc.userId.toHexString(),
    ownerRole: doc.ownerRole,
    type: doc.type,
    source: doc.source,
    amountPaise: doc.amountPaise,
    availableAfterPaise: doc.availableAfterPaise,
    heldAfterPaise: doc.heldAfterPaise,
    referenceType: doc.referenceType,
    referenceId: doc.referenceId.toHexString(),
    idempotencyKey: doc.idempotencyKey,
    description: doc.description ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

function toBalances(doc: WalletDocument): WalletBalances {
  return {
    availableBalancePaise: paise(doc.availableBalancePaise),
    heldBalancePaise: paise(doc.heldBalancePaise),
    lifetimeCreditPaise: paise(doc.lifetimeCreditPaise),
    lifetimeDebitPaise: paise(doc.lifetimeDebitPaise),
  };
}

function sameEntryFingerprint(
  existing: WalletTransactionDocument,
  input: RecordLedgerEntryInput,
  idempotencyKey: string,
): boolean {
  return (
    existing.userId.toHexString() === input.userId &&
    existing.ownerRole === input.ownerRole &&
    existing.type === input.type &&
    existing.source === input.source &&
    existing.amountPaise === input.amountPaise &&
    existing.referenceType === input.referenceType &&
    existing.referenceId.toHexString() === input.referenceId &&
    existing.idempotencyKey === idempotencyKey
  );
}

const defaultStore: WalletLedgerStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async findWalletByUserId(userId, session, ownerRole) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (ownerRole !== undefined) filter['ownerRole'] = ownerRole;
    return WalletModel.findOne(filter)
      .session(session ?? null)
      .lean<WalletDocument>()
      .exec();
  },

  async createWallet(input, session) {
    const [created] = await WalletModel.create(
      [
        {
          userId: new Types.ObjectId(input.userId),
          ownerRole: input.ownerRole,
          currency: 'INR',
          availableBalancePaise: 0,
          heldBalancePaise: 0,
          lifetimeCreditPaise: 0,
          lifetimeDebitPaise: 0,
          status: 'active',
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to create wallet');
    return created.toObject() as unknown as WalletDocument;
  },

  async applyBalanceDelta({ walletId, type, amountPaise, allowedStatuses, session }) {
    const { guard, inc } = deltaUpdateFor(type, amountPaise);
    return WalletModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(walletId),
        status: { $in: [...allowedStatuses] },
        ...guard,
      },
      { $inc: inc },
      { session, returnDocument: 'after' },
    )
      .lean<WalletDocument>()
      .exec();
  },

  async findTransactionByIdempotencyKey(idempotencyKey, session) {
    return WalletTransactionModel.findOne({ idempotencyKey })
      .session(session ?? null)
      .lean<WalletTransactionDocument>()
      .exec();
  },

  async appendTransaction(input, session) {
    const [created] = await WalletTransactionModel.create(
      [
        {
          walletId: new Types.ObjectId(input.walletId),
          userId: new Types.ObjectId(input.userId),
          ownerRole: input.ownerRole,
          type: input.type,
          source: input.source,
          amountPaise: input.amountPaise,
          availableAfterPaise: input.availableAfterPaise,
          heldAfterPaise: input.heldAfterPaise,
          referenceType: input.referenceType,
          referenceId: new Types.ObjectId(input.referenceId),
          idempotencyKey: input.idempotencyKey,
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to append wallet transaction');
    return created.toObject() as unknown as WalletTransactionDocument;
  },

  async listTransactions({ userId, limit, beforeCreatedAt, session }) {
    const filter: Record<string, unknown> = { userId: new Types.ObjectId(userId) };
    if (beforeCreatedAt) filter['createdAt'] = { $lt: beforeCreatedAt };
    return WalletTransactionModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit)
      .session(session ?? null)
      .lean<WalletTransactionDocument[]>()
      .exec();
  },

  async listTransactionsForReconciliation({ walletId, maxEntries, session }) {
    return WalletTransactionModel.find({ walletId: new Types.ObjectId(walletId) })
      .sort({ createdAt: 1, _id: 1 })
      .limit(maxEntries)
      .session(session ?? null)
      .lean<WalletTransactionDocument[]>()
      .exec();
  },
};

export interface WalletServiceDependencies {
  store?: WalletLedgerStore;
}

export interface WalletService {
  getOrCreateWallet(input: {
    userId: string;
    ownerRole: UserRole;
    session?: ClientSession | undefined;
  }): Promise<WalletView>;
  getWallet(
    userId: string,
    session?: ClientSession,
    ownerRole?: UserRole,
  ): Promise<WalletView | null>;
  recordLedgerEntry(input: RecordLedgerEntryInput): Promise<RecordLedgerEntryResult>;
  listTransactions(input: {
    userId: string;
    limit?: number | undefined;
    beforeCreatedAt?: Date | undefined;
    session?: ClientSession | undefined;
  }): Promise<WalletTransactionView[]>;
  reconcileWallet(
    userId: string,
    options?: {
      maxEntries?: number | undefined;
      session?: ClientSession | undefined;
      ownerRole?: UserRole | undefined;
    },
  ): Promise<WalletReconciliationResult>;
}

export function createWalletService(deps: WalletServiceDependencies = {}): WalletService {
  const store = deps.store ?? defaultStore;

  return {
    async getOrCreateWallet(input) {
      assertObjectId(input.userId, 'userId');
      try {
        const wallet = await store.runInTransaction(async (session) => {
          const existing = await store.findWalletByUserId(input.userId, session, input.ownerRole);
          if (existing) {
            if (existing.ownerRole !== input.ownerRole) {
              throw new AppError('ROLE_MISMATCH', 'Wallet role does not match user role');
            }
            return existing;
          }
          return store.createWallet({ userId: input.userId, ownerRole: input.ownerRole }, session);
        }, input.session);
        return toWalletView(wallet);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await store.findWalletByUserId(input.userId, undefined, input.ownerRole);
          if (existing) {
            if (existing.ownerRole !== input.ownerRole) {
              throw new AppError('ROLE_MISMATCH', 'Wallet role does not match user role');
            }
            return toWalletView(existing);
          }
        }
        throw error;
      }
    },

    async getWallet(userId, session, ownerRole) {
      assertObjectId(userId, 'userId');
      const wallet = await store.findWalletByUserId(userId, session, ownerRole);
      return wallet ? toWalletView(wallet) : null;
    },

    async recordLedgerEntry(input) {
      assertObjectId(input.userId, 'userId');
      assertObjectId(input.referenceId, 'referenceId');
      if (!Number.isSafeInteger(input.amountPaise) || input.amountPaise <= 0) {
        throw new AppError('VALIDATION_ERROR', 'amountPaise must be a positive integer');
      }
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
      const allowedStatuses = allowedStatusesFor(input.type);

      try {
        return await store.runInTransaction(async (session) => {
          const existingEntry = await store.findTransactionByIdempotencyKey(
            idempotencyKey,
            session,
          );
          if (existingEntry) {
            if (!sameEntryFingerprint(existingEntry, input, idempotencyKey)) {
              throw new AppError(
                'CONFLICT',
                'Idempotency key already used with different ledger parameters',
              );
            }
            const wallet = await store.findWalletByUserId(input.userId, session, input.ownerRole);
            if (!wallet) {
              throw new AppError('CONFLICT', 'Wallet missing for existing ledger transaction');
            }
            return {
              wallet: toWalletView(wallet),
              entry: toTransactionView(existingEntry),
              replayed: true,
            };
          }

          let wallet = await store.findWalletByUserId(input.userId, session, input.ownerRole);
          if (!wallet) {
            if (input.type !== 'credit') {
              throw new AppError('NOT_FOUND', 'Wallet not found');
            }
            wallet = await store.createWallet(
              { userId: input.userId, ownerRole: input.ownerRole },
              session,
            );
          }
          if (wallet.ownerRole !== input.ownerRole) {
            throw new AppError('ROLE_MISMATCH', 'Wallet role does not match user role');
          }
          if (!allowedStatuses.includes(wallet.status)) {
            throw new AppError(
              'FORBIDDEN',
              `Wallet is ${wallet.status} and cannot process ${input.type} transactions`,
            );
          }

          // Validate arithmetic transition and exact identity before issuing the conditional write.
          computeLedgerDelta(toBalances(wallet), input.type, input.amountPaise);

          const updatedWallet = await store.applyBalanceDelta({
            walletId: wallet._id.toHexString(),
            type: input.type,
            amountPaise: input.amountPaise,
            allowedStatuses,
            session,
          });
          if (!updatedWallet) {
            if (input.type === 'debit' || input.type === 'hold') {
              throw new AppError(
                'INSUFFICIENT_WALLET_BALANCE',
                'Insufficient available wallet balance',
              );
            }
            throw new AppError('CONFLICT', 'Wallet state changed concurrently during transaction');
          }

          const entry = await store.appendTransaction(
            {
              walletId: updatedWallet._id.toHexString(),
              userId: input.userId,
              ownerRole: input.ownerRole,
              type: input.type,
              source: input.source,
              amountPaise: input.amountPaise,
              availableAfterPaise: updatedWallet.availableBalancePaise,
              heldAfterPaise: updatedWallet.heldBalancePaise,
              referenceType: input.referenceType,
              referenceId: input.referenceId,
              idempotencyKey,
              ...(input.description === undefined ? {} : { description: input.description }),
              ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
            },
            session,
          );

          return {
            wallet: toWalletView(updatedWallet),
            entry: toTransactionView(entry),
            replayed: false,
          };
        }, input.session);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const existingEntry = await store.findTransactionByIdempotencyKey(idempotencyKey);
          if (existingEntry) {
            if (!sameEntryFingerprint(existingEntry, input, idempotencyKey)) {
              throw new AppError(
                'CONFLICT',
                'Idempotency key already used with different ledger parameters',
              );
            }
            const wallet = await store.findWalletByUserId(input.userId, undefined, input.ownerRole);
            if (!wallet) {
              throw new AppError('CONFLICT', 'Wallet missing for existing ledger transaction');
            }
            return {
              wallet: toWalletView(wallet),
              entry: toTransactionView(existingEntry),
              replayed: true,
            };
          }
        }
        throw error;
      }
    },

    async listTransactions(input) {
      assertObjectId(input.userId, 'userId');
      const limit = Math.min(MAX_TX_LIST_LIMIT, Math.max(1, input.limit ?? DEFAULT_TX_LIST_LIMIT));
      const docs = await store.listTransactions({
        userId: input.userId,
        limit,
        ...(input.beforeCreatedAt ? { beforeCreatedAt: input.beforeCreatedAt } : {}),
        ...(input.session ? { session: input.session } : {}),
      });
      return docs.map(toTransactionView);
    },

    async reconcileWallet(userId, options = {}) {
      assertObjectId(userId, 'userId');
      const wallet = await store.findWalletByUserId(userId, options.session, options.ownerRole);
      if (!wallet) {
        throw new AppError('NOT_FOUND', 'Wallet not found');
      }
      const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_RECONCILE_MAX_ENTRIES);
      const entries = await store.listTransactionsForReconciliation({
        walletId: wallet._id.toHexString(),
        maxEntries,
        ...(options.session ? { session: options.session } : {}),
      });
      return reconcileWalletLedger(
        toBalances(wallet),
        entries.map((entry) => ({
          id: entry._id.toHexString(),
          idempotencyKey: entry.idempotencyKey,
          type: entry.type,
          amountPaise: entry.amountPaise,
          availableAfterPaise: entry.availableAfterPaise,
          heldAfterPaise: entry.heldAfterPaise,
        })),
      );
    },
  };
}
