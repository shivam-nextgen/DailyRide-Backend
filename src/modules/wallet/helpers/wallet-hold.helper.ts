import { AppError } from '@/errors/app-error.js';
import type { PlaceWalletHoldInput, WalletHoldDto } from '../interfaces/wallet-hold.interface.js';
import type { WalletHoldDocument } from '../models/wallet-hold.model.js';

/** Validates that a monetary amount in paise is a strictly positive safe integer. */
export function assertPositiveAmount(amount: number, fieldName: string): void {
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

/** Converts a Mongoose `WalletHoldDocument` into a public `WalletHoldDto`. */
export function toWalletHoldDto(doc: WalletHoldDocument): WalletHoldDto {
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

/** Checks idempotent equivalence between an existing hold record and a `placeHold` request. */
export function matchesExistingHold(
  existing: WalletHoldDocument,
  input: PlaceWalletHoldInput,
): boolean {
  return (
    existing.passengerId.toHexString() === input.passengerId &&
    existing.estimatedFarePaise === input.estimatedFarePaise
  );
}
