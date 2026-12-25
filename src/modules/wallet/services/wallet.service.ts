import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import type { WalletStatus, WalletTransactionType } from '@/types/enums.js';
import { paise } from '@/utils/money.js';
import { assertIdempotencyKey } from '@/utils/validation.js';
import {
  computeLedgerDelta,
  reconcileWalletLedger,
  type WalletBalances,
} from '../helpers/ledger.helper.js';
import type {
  RecordLedgerEntryInput,
  WalletDto,
  WalletService,
  WalletServiceDependencies,
  WalletTransactionDto,
} from '../interfaces/wallet.interface.js';
import type { WalletDocument, WalletTransactionDocument } from '../models/wallet.model.js';
import { defaultWalletRepository } from '../repositories/wallet.repository.js';

export const DEFAULT_TX_LIST_LIMIT = 20;
export const MAX_TX_LIST_LIMIT = 100;
export const DEFAULT_RECONCILE_MAX_ENTRIES = 10_000;

function allowedStatusesFor(type: WalletTransactionType): readonly WalletStatus[] {
  // Releases and settlements may complete on a frozen wallet so existing rides are never stranded.
  if (type === 'release' || type === 'settlement') return ['active', 'frozen'];
  return ['active'];
}

function toWalletDto(doc: WalletDocument): WalletDto {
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

function toTransactionDto(doc: WalletTransactionDocument): WalletTransactionDto {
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

/**
 * Creates the transactional wallet ledger service. Every balance mutation writes an append-only
 * `WalletTransaction` inside the same MongoDB transaction and enforces idempotency keys.
 */
export function createWalletService(deps: WalletServiceDependencies = {}): WalletService {
  const store = deps.store ?? defaultWalletRepository;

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
        return toWalletDto(wallet);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await store.findWalletByUserId(input.userId, undefined, input.ownerRole);
          if (existing) {
            if (existing.ownerRole !== input.ownerRole) {
              throw new AppError('ROLE_MISMATCH', 'Wallet role does not match user role');
            }
            return toWalletDto(existing);
          }
        }
        throw error;
      }
    },

    async getWallet(userId, session, ownerRole) {
      assertObjectId(userId, 'userId');
      const wallet = await store.findWalletByUserId(userId, session, ownerRole);
      return wallet ? toWalletDto(wallet) : null;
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
              wallet: toWalletDto(wallet),
              entry: toTransactionDto(existingEntry),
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
            wallet: toWalletDto(updatedWallet),
            entry: toTransactionDto(entry),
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
              wallet: toWalletDto(wallet),
              entry: toTransactionDto(existingEntry),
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
      return docs.map(toTransactionDto);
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
