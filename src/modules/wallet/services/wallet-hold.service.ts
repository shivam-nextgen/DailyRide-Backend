import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import type {
  PlaceWalletHoldInput,
  WalletHoldDto,
  WalletHoldService,
  WalletHoldServiceDependencies,
} from '../interfaces/wallet-hold.interface.js';
import type { WalletHoldDocument } from '../models/wallet-hold.model.js';
import { defaultWalletHoldRepository } from '../repositories/wallet-hold.repository.js';

export const DEFAULT_HOLD_EXPIRY_BATCH_SIZE = 100;
export const MAX_HOLD_EXPIRY_BATCH_SIZE = 500;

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

function toDto(doc: WalletHoldDocument): WalletHoldDto {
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

/**
 * Manages per-booking wallet holds (`walletHolds`) tightly coupled with the append-only ledger
 * inside a single MongoDB transaction. Concurrent holds can never overdraw available balance, and
 * partial/full releases are idempotent and guarded against double-release.
 */
export function createWalletHoldService(deps: WalletHoldServiceDependencies): WalletHoldService {
  const { wallet } = deps;
  const store = deps.store ?? defaultWalletHoldRepository;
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
      return doc ? toDto(doc) : null;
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
            return { hold: toDto(existing), wallet: currentWallet, replayed: true };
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
            hold: toDto(hold),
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
              return { hold: toDto(existing), wallet: currentWallet, replayed: true };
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
            hold: toDto(existing),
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
            hold: toDto(existing),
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
            hold: toDto(existing),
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
            hold: toDto(existing),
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
          hold: toDto(updated),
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
            hold: toDto(existing),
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
          hold: toDto(updated),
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
