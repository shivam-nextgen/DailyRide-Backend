import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { WalletHoldStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { WalletHoldModel, type WalletHoldDocument } from './wallet-hold.model.js';
import type { WalletService, WalletView } from './wallet.service.js';

const DUPLICATE_KEY = 11000;
export const DEFAULT_HOLD_EXPIRY_BATCH_SIZE = 100;
export const MAX_HOLD_EXPIRY_BATCH_SIZE = 500;

export type WalletHoldReleaseOutcome =
  | 'released'
  | 'partially_released'
  | 'replayed'
  | 'already_released'
  | 'not_found'
  | 'not_expired'
  | 'status_mismatch';

export interface WalletHoldView {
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

export interface PlaceWalletHoldInput {
  passengerId: string;
  bookingId: string;
  estimatedFarePaise: number;
  expiresAt?: Date | undefined;
  idempotencyKey?: string | undefined;
  session?: ClientSession | undefined;
}

export interface PlaceWalletHoldResult {
  hold: WalletHoldView;
  wallet: WalletView;
  replayed: boolean;
}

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
  hold: WalletHoldView | null;
  wallet: WalletView | null;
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
  hold: WalletHoldView;
  wallet: WalletView;
  replayed: boolean;
}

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

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function assertPositiveAmount(amount: number, fieldName: string): void {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a positive integer`);
  }
}

/** Exact remaining held amount on a hold document (never negative). */
export function remainingHeldPaise(
  hold: Pick<WalletHoldDocument, 'estimatedFarePaise' | 'releasedPaise' | 'settledFarePaise'>,
): number {
  const remaining = hold.estimatedFarePaise - hold.releasedPaise - (hold.settledFarePaise ?? 0);
  return Math.max(0, remaining);
}

function toView(doc: WalletHoldDocument): WalletHoldView {
  return {
    id: doc._id.toHexString(),
    walletId: doc.walletId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    bookingId: doc.bookingId.toHexString(),
    estimatedFarePaise: doc.estimatedFarePaise,
    releasedPaise: doc.releasedPaise,
    settledFarePaise: doc.settledFarePaise ?? null,
    remainingHeldPaise: remainingHeldPaise(doc),
    status: doc.status,
    expiresAt: doc.expiresAt ? doc.expiresAt.toISOString() : null,
    settledAt: doc.settledAt ? doc.settledAt.toISOString() : null,
    releasedAt: doc.releasedAt ? doc.releasedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const defaultStore: WalletHoldStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async findByBookingId(bookingId, session) {
    return WalletHoldModel.findOne({ bookingId: new Types.ObjectId(bookingId) })
      .session(session ?? null)
      .lean<WalletHoldDocument>()
      .exec();
  },

  async findExpiredActive(now, limit, session) {
    return WalletHoldModel.find({
      status: 'active',
      expiresAt: { $lte: now },
    })
      .sort({ expiresAt: 1, _id: 1 })
      .limit(limit)
      .session(session ?? null)
      .lean<WalletHoldDocument[]>()
      .exec();
  },

  async createHold(input, session) {
    const [created] = await WalletHoldModel.create(
      [
        {
          walletId: new Types.ObjectId(input.walletId),
          passengerId: new Types.ObjectId(input.passengerId),
          bookingId: new Types.ObjectId(input.bookingId),
          estimatedFarePaise: input.estimatedFarePaise,
          releasedPaise: 0,
          status: 'active',
          ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        },
      ],
      { session },
    );
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to persist wallet hold');
    return created.toObject() as unknown as WalletHoldDocument;
  },

  async updateReleasedIfUnchanged({
    bookingId,
    expectedReleasedPaise,
    nextReleasedPaise,
    markReleased,
    releasedAt,
    session,
  }) {
    const setFields: Record<string, unknown> = { releasedPaise: nextReleasedPaise };
    if (markReleased) {
      setFields['status'] = 'released';
      if (releasedAt) setFields['releasedAt'] = releasedAt;
    }
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
        releasedPaise: expectedReleasedPaise,
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },

  async markSettledIfActive({
    bookingId,
    expectedReleasedPaise,
    settledFarePaise,
    nextReleasedPaise,
    settledAt,
    releasedAt,
    session,
  }) {
    const setFields: Record<string, unknown> = {
      status: 'settled',
      settledFarePaise,
      releasedPaise: nextReleasedPaise,
      settledAt,
    };
    if (releasedAt) setFields['releasedAt'] = releasedAt;
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
        releasedPaise: expectedReleasedPaise,
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },

  async markExceptionIfActive({ bookingId, session }) {
    return WalletHoldModel.findOneAndUpdate(
      {
        bookingId: new Types.ObjectId(bookingId),
        status: 'active',
      },
      { $set: { status: 'exception' } },
      { session, returnDocument: 'after' },
    )
      .lean<WalletHoldDocument>()
      .exec();
  },
};

export interface WalletHoldServiceDependencies {
  wallet: WalletService;
  store?: WalletHoldStore;
  clock?: Clock;
}

export interface WalletHoldService {
  getHoldByBookingId(bookingId: string, session?: ClientSession): Promise<WalletHoldView | null>;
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

/**
 * Manages per-booking wallet holds (`walletHolds`) tightly coupled with F01's append-only ledger
 * inside a single MongoDB transaction. Concurrent holds can never overdraw available balance, and
 * partial/full releases are idempotent and guarded against double-release.
 */
export function createWalletHoldService(deps: WalletHoldServiceDependencies): WalletHoldService {
  const { wallet } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  function matchesExistingHold(existing: WalletHoldDocument, input: PlaceWalletHoldInput): boolean {
    return (
      existing.passengerId.toHexString() === input.passengerId &&
      existing.estimatedFarePaise === input.estimatedFarePaise
    );
  }

  const service: WalletHoldService = {
    async getHoldByBookingId(bookingId, session) {
      assertObjectId(bookingId, 'bookingId');
      const doc = await store.findByBookingId(bookingId, session);
      return doc ? toView(doc) : null;
    },

    async placeHold(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.bookingId, 'bookingId');
      assertPositiveAmount(input.estimatedFarePaise, 'estimatedFarePaise');

      if (input.expiresAt && input.expiresAt.getTime() <= clock.now().getTime()) {
        throw new AppError('VALIDATION_ERROR', 'Hold expiry must be in the future');
      }

      const idempotencyKey = input.idempotencyKey ?? `hold:${input.bookingId}`;

      try {
        return await store.runInTransaction(async (session) => {
          const existing = await store.findByBookingId(input.bookingId, session);
          if (existing) {
            if (existing.status !== 'active' || !matchesExistingHold(existing, input)) {
              throw new AppError(
                'CONFLICT',
                'Wallet hold already exists for this booking with different state or amount',
              );
            }
            const currentWallet = await wallet.getWallet(input.passengerId, session, 'passenger');
            if (!currentWallet) {
              throw new AppError('CONFLICT', 'Wallet missing for existing hold');
            }
            return { hold: toView(existing), wallet: currentWallet, replayed: true };
          }

          const ledgerResult = await wallet.recordLedgerEntry({
            userId: input.passengerId,
            ownerRole: 'passenger',
            type: 'hold',
            source: 'ride_hold',
            amountPaise: input.estimatedFarePaise,
            referenceType: 'booking',
            referenceId: input.bookingId,
            idempotencyKey,
            description: 'Estimated fare held for booking',
            session,
          });

          const hold = await store.createHold(
            {
              walletId: ledgerResult.wallet.id,
              passengerId: input.passengerId,
              bookingId: input.bookingId,
              estimatedFarePaise: input.estimatedFarePaise,
              ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
            },
            session,
          );

          return {
            hold: toView(hold),
            wallet: ledgerResult.wallet,
            replayed: ledgerResult.replayed,
          };
        }, input.session);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const existing = await store.findByBookingId(input.bookingId);
          if (existing && existing.status === 'active' && matchesExistingHold(existing, input)) {
            const currentWallet = await wallet.getWallet(input.passengerId, undefined, 'passenger');
            if (currentWallet) {
              return { hold: toView(existing), wallet: currentWallet, replayed: true };
            }
          }
          throw new AppError('CONFLICT', 'Wallet hold conflict for this booking', { cause: error });
        }
        throw error;
      }
    },

    async releaseHold(input) {
      assertObjectId(input.bookingId, 'bookingId');
      if (input.amountPaise !== undefined) {
        assertPositiveAmount(input.amountPaise, 'amountPaise');
      }
      const now = clock.now();

      return store.runInTransaction(async (session) => {
        const existing = await store.findByBookingId(input.bookingId, session);
        if (!existing) {
          return {
            outcome: 'not_found',
            releasedAmountPaise: 0,
            remainingHeldPaise: 0,
            hold: null,
            wallet: null,
            replayed: false,
          };
        }

        if (existing.status === 'released') {
          const currentWallet = await wallet.getWallet(
            existing.passengerId.toHexString(),
            session,
            'passenger',
          );
          return {
            outcome: 'already_released',
            releasedAmountPaise: 0,
            remainingHeldPaise: 0,
            hold: toView(existing),
            wallet: currentWallet,
            replayed: true,
          };
        }

        if (existing.status !== 'active') {
          const currentWallet = await wallet.getWallet(
            existing.passengerId.toHexString(),
            session,
            'passenger',
          );
          return {
            outcome: 'status_mismatch',
            releasedAmountPaise: 0,
            remainingHeldPaise: remainingHeldPaise(existing),
            hold: toView(existing),
            wallet: currentWallet,
            replayed: false,
          };
        }

        if (
          input.allowExpiredOnly &&
          (!existing.expiresAt || existing.expiresAt.getTime() > now.getTime())
        ) {
          const currentWallet = await wallet.getWallet(
            existing.passengerId.toHexString(),
            session,
            'passenger',
          );
          return {
            outcome: 'not_expired',
            releasedAmountPaise: 0,
            remainingHeldPaise: remainingHeldPaise(existing),
            hold: toView(existing),
            wallet: currentWallet,
            replayed: false,
          };
        }

        const remaining = remainingHeldPaise(existing);
        const releaseAmount = input.amountPaise ?? remaining;
        if (releaseAmount <= 0 || releaseAmount > remaining) {
          throw new AppError(
            'CONFLICT',
            'Release amount exceeds the remaining held balance for this booking',
          );
        }

        const isFullRelease = releaseAmount === remaining;
        const idempotencyKey =
          input.idempotencyKey ??
          (isFullRelease
            ? `release:${input.bookingId}`
            : `release:${input.bookingId}:${String(existing.releasedPaise)}:${String(releaseAmount)}`);

        const ledgerResult = await wallet.recordLedgerEntry({
          userId: existing.passengerId.toHexString(),
          ownerRole: 'passenger',
          type: 'release',
          source: 'ride_hold',
          amountPaise: releaseAmount,
          referenceType: 'booking',
          referenceId: input.bookingId,
          idempotencyKey,
          description:
            input.description ?? (isFullRelease ? 'Wallet hold released' : 'Partial hold release'),
          session,
        });

        // Idempotent retry of a previously recorded partial release: do not double-update hold.
        if (ledgerResult.replayed) {
          return {
            outcome: 'replayed',
            releasedAmountPaise: 0,
            remainingHeldPaise: remaining,
            hold: toView(existing),
            wallet: ledgerResult.wallet,
            replayed: true,
          };
        }

        const nextReleased = existing.releasedPaise + releaseAmount;
        const markReleased = nextReleased === existing.estimatedFarePaise;
        const updated = await store.updateReleasedIfUnchanged({
          bookingId: input.bookingId,
          expectedReleasedPaise: existing.releasedPaise,
          nextReleasedPaise: nextReleased,
          markReleased,
          releasedAt: markReleased ? now : undefined,
          session,
        });
        if (!updated) {
          throw new AppError(
            'CONFLICT',
            'Wallet hold changed concurrently while releasing balance',
          );
        }

        return {
          outcome: markReleased ? 'released' : 'partially_released',
          releasedAmountPaise: releaseAmount,
          remainingHeldPaise: remainingHeldPaise(updated),
          hold: toView(updated),
          wallet: ledgerResult.wallet,
          replayed: false,
        };
      }, input.session);
    },

    async settleHold(input) {
      assertObjectId(input.bookingId, 'bookingId');
      assertPositiveAmount(input.settleAmountPaise, 'settleAmountPaise');
      const now = clock.now();
      const releaseRemainder = input.releaseRemainder ?? true;

      return store.runInTransaction(async (session) => {
        const existing = await store.findByBookingId(input.bookingId, session);
        if (!existing) {
          throw new AppError('NOT_FOUND', 'Wallet hold not found for this booking');
        }
        if (existing.status === 'settled') {
          const currentWallet = await wallet.getWallet(
            existing.passengerId.toHexString(),
            session,
            'passenger',
          );
          if (!currentWallet) {
            throw new AppError('CONFLICT', 'Wallet missing for settled hold');
          }
          return {
            settledAmountPaise: existing.settledFarePaise ?? 0,
            releasedRemainderPaise: 0,
            hold: toView(existing),
            wallet: currentWallet,
            replayed: true,
          };
        }
        if (existing.status !== 'active') {
          throw new AppError('CONFLICT', `Wallet hold cannot be settled from "${existing.status}"`);
        }

        const remaining = remainingHeldPaise(existing);
        if (input.settleAmountPaise > remaining) {
          throw new AppError(
            'SETTLEMENT_EXCEPTION',
            'Settlement amount exceeds held wallet balance',
          );
        }

        const baseKey = input.idempotencyKey ?? `settle:${input.bookingId}`;
        const settleLedger = await wallet.recordLedgerEntry({
          userId: existing.passengerId.toHexString(),
          ownerRole: 'passenger',
          type: 'settlement',
          source: 'ride_payment',
          amountPaise: input.settleAmountPaise,
          referenceType: 'booking',
          referenceId: input.bookingId,
          idempotencyKey: baseKey,
          description: input.description ?? 'Booking wallet hold settlement',
          session,
        });

        let latestWallet = settleLedger.wallet;
        const remainder = releaseRemainder ? remaining - input.settleAmountPaise : 0;
        if (remainder > 0) {
          const releaseLedger = await wallet.recordLedgerEntry({
            userId: existing.passengerId.toHexString(),
            ownerRole: 'passenger',
            type: 'release',
            source: 'ride_hold',
            amountPaise: remainder,
            referenceType: 'booking',
            referenceId: input.bookingId,
            idempotencyKey: `${baseKey}:release_remainder`,
            description: 'Unused wallet hold remainder released',
            session,
          });
          latestWallet = releaseLedger.wallet;
        }

        const updated = await store.markSettledIfActive({
          bookingId: input.bookingId,
          expectedReleasedPaise: existing.releasedPaise,
          settledFarePaise: input.settleAmountPaise,
          nextReleasedPaise: existing.releasedPaise + remainder,
          settledAt: now,
          ...(remainder > 0 ? { releasedAt: now } : {}),
          session,
        });
        if (!updated) {
          throw new AppError('CONFLICT', 'Wallet hold changed concurrently during settlement');
        }

        return {
          settledAmountPaise: input.settleAmountPaise,
          releasedRemainderPaise: remainder,
          hold: toView(updated),
          wallet: latestWallet,
          replayed: false,
        };
      }, input.session);
    },

    async markException(input) {
      assertObjectId(input.bookingId, 'bookingId');
      return store.runInTransaction(async (session) => {
        const updated = await store.markExceptionIfActive({
          bookingId: input.bookingId,
          session,
        });
        return updated !== null;
      }, input.session);
    },

    async releaseExpiredHolds(input = {}) {
      const maxBatchSize = Math.min(
        MAX_HOLD_EXPIRY_BATCH_SIZE,
        Math.max(1, input.maxBatchSize ?? DEFAULT_HOLD_EXPIRY_BATCH_SIZE),
      );

      let targetBookingIds: string[];
      if (input.bookingIds) {
        targetBookingIds = [...new Set(input.bookingIds)].slice(0, maxBatchSize);
      } else {
        const expired = await store.findExpiredActive(clock.now(), maxBatchSize, input.session);
        targetBookingIds = expired.map((doc) => doc.bookingId.toHexString());
      }

      const releasedBookingIds: string[] = [];
      const skippedBookingIds: string[] = [];
      const failed: { bookingId: string; reason: string }[] = [];

      for (const bookingId of targetBookingIds) {
        try {
          const result = await service.releaseHold({
            bookingId,
            allowExpiredOnly: true,
            description: 'Wallet hold expired',
            ...(input.session ? { session: input.session } : {}),
          });
          if (result.outcome === 'released' || result.outcome === 'partially_released') {
            releasedBookingIds.push(bookingId);
          } else {
            skippedBookingIds.push(bookingId);
          }
        } catch (error) {
          failed.push({
            bookingId,
            reason: error instanceof Error ? error.message : 'Unexpected hold release error',
          });
        }
      }

      return { releasedBookingIds, skippedBookingIds, failed };
    },
  };

  return service;
}
