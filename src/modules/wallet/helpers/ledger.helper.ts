import { z } from 'zod';
import { AppError } from '@/errors/app-error.js';
import type { WalletTransactionType } from '@/types/enums.js';
import { addPaise, paise, subtractPaise, type Paise } from '@/utils/money.js';

export const WalletReferenceType = {
  values: ['booking', 'payment', 'refund', 'payout', 'admin_adjustment'] as const,
  schema: z.enum(['booking', 'payment', 'refund', 'payout', 'admin_adjustment']),
};
export type WalletReferenceType = (typeof WalletReferenceType.values)[number];

/** Snapshot of a wallet's four accounting buckets in integer paise. */
export interface WalletBalances {
  availableBalancePaise: Paise;
  heldBalancePaise: Paise;
  lifetimeCreditPaise: Paise;
  lifetimeDebitPaise: Paise;
}

/** Minimal immutable ledger entry shape needed for wallet replay reconciliation. */
export interface WalletLedgerEntryLike {
  id: string;
  idempotencyKey: string;
  type: WalletTransactionType;
  amountPaise: number;
  availableAfterPaise: number;
  heldAfterPaise: number;
}

/** Result of replaying a wallet's ledger against its persisted balance snapshot. */
export interface WalletReconciliationResult {
  balanced: boolean;
  entryCount: number;
  expected: WalletBalances;
  actual: WalletBalances;
  discrepancies: string[];
}

/** Returns zeroed `WalletBalances` for starting ledger replay reconciliation. */
export function zeroBalances(): WalletBalances {
  return {
    availableBalancePaise: paise(0),
    heldBalancePaise: paise(0),
    lifetimeCreditPaise: paise(0),
    lifetimeDebitPaise: paise(0),
  };
}

/**
 * Verifies the fundamental double-bucket wallet accounting identity using BigInt:
 *   available + held === lifetimeCredit - lifetimeDebit
 */
export function isBalanceIdentityValid(balances: WalletBalances): boolean {
  const buckets = BigInt(balances.availableBalancePaise) + BigInt(balances.heldBalancePaise);
  const net = BigInt(balances.lifetimeCreditPaise) - BigInt(balances.lifetimeDebitPaise);
  return buckets === net;
}

/**
 * Computes the next wallet balance snapshot for one immutable ledger entry.
 *
 * Transition rules (all integer paise, never negative):
 * - `credit`:     available + amt, held unchanged, lifetimeCredit + amt
 * - `debit`:      available - amt, held unchanged, lifetimeDebit + amt  (requires available >= amt)
 * - `hold`:       available - amt, held + amt                           (requires available >= amt)
 * - `release`:    available + amt, held - amt                           (requires held >= amt)
 * - `settlement`: available unchanged, held - amt, lifetimeDebit + amt  (requires held >= amt)
 */
export function computeLedgerDelta(
  current: WalletBalances,
  type: WalletTransactionType,
  amountPaise: number,
): WalletBalances {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw new AppError('VALIDATION_ERROR', 'amountPaise must be a positive integer');
  }
  const amount = paise(amountPaise);

  let next: WalletBalances;
  switch (type) {
    case 'credit':
      next = {
        availableBalancePaise: addPaise(current.availableBalancePaise, amount),
        heldBalancePaise: current.heldBalancePaise,
        lifetimeCreditPaise: addPaise(current.lifetimeCreditPaise, amount),
        lifetimeDebitPaise: current.lifetimeDebitPaise,
      };
      break;
    case 'debit':
      if (current.availableBalancePaise < amount) {
        throw new AppError('INSUFFICIENT_WALLET_BALANCE', 'Insufficient available wallet balance');
      }
      next = {
        availableBalancePaise: subtractPaise(current.availableBalancePaise, amount),
        heldBalancePaise: current.heldBalancePaise,
        lifetimeCreditPaise: current.lifetimeCreditPaise,
        lifetimeDebitPaise: addPaise(current.lifetimeDebitPaise, amount),
      };
      break;
    case 'hold':
      if (current.availableBalancePaise < amount) {
        throw new AppError(
          'INSUFFICIENT_WALLET_BALANCE',
          'Insufficient available wallet balance to place hold',
        );
      }
      next = {
        availableBalancePaise: subtractPaise(current.availableBalancePaise, amount),
        heldBalancePaise: addPaise(current.heldBalancePaise, amount),
        lifetimeCreditPaise: current.lifetimeCreditPaise,
        lifetimeDebitPaise: current.lifetimeDebitPaise,
      };
      break;
    case 'release':
      if (current.heldBalancePaise < amount) {
        throw new AppError('CONFLICT', 'Held wallet balance is lower than release amount');
      }
      next = {
        availableBalancePaise: addPaise(current.availableBalancePaise, amount),
        heldBalancePaise: subtractPaise(current.heldBalancePaise, amount),
        lifetimeCreditPaise: current.lifetimeCreditPaise,
        lifetimeDebitPaise: current.lifetimeDebitPaise,
      };
      break;
    case 'settlement':
      if (current.heldBalancePaise < amount) {
        throw new AppError('CONFLICT', 'Held wallet balance is lower than settlement amount');
      }
      next = {
        availableBalancePaise: current.availableBalancePaise,
        heldBalancePaise: subtractPaise(current.heldBalancePaise, amount),
        lifetimeCreditPaise: current.lifetimeCreditPaise,
        lifetimeDebitPaise: addPaise(current.lifetimeDebitPaise, amount),
      };
      break;
  }

  if (!isBalanceIdentityValid(next)) {
    throw new AppError('INTERNAL_ERROR', 'Wallet accounting identity violated');
  }
  return next;
}

/**
 * Replays an ordered list of append-only ledger entries from zero balances and compares both
 * every intermediate running balance snapshot and the final wallet totals.
 */
export function reconcileWalletLedger(
  actual: WalletBalances,
  entries: readonly WalletLedgerEntryLike[],
): WalletReconciliationResult {
  const discrepancies: string[] = [];
  let running = zeroBalances();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    try {
      running = computeLedgerDelta(running, entry.type, entry.amountPaise);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'invalid transition';
      discrepancies.push(
        `Entry #${String(i)} (${entry.idempotencyKey}): failed to apply ${entry.type} ${String(entry.amountPaise)} (${reason})`,
      );
      break;
    }

    if (
      running.availableBalancePaise !== entry.availableAfterPaise ||
      running.heldBalancePaise !== entry.heldAfterPaise
    ) {
      discrepancies.push(
        `Entry #${String(i)} (${entry.idempotencyKey}): snapshot mismatch (expected available=${String(running.availableBalancePaise)}, held=${String(running.heldBalancePaise)}; got available=${String(entry.availableAfterPaise)}, held=${String(entry.heldAfterPaise)})`,
      );
    }
  }

  if (!isBalanceIdentityValid(actual)) {
    discrepancies.push(
      `Wallet identity violated: available(${String(actual.availableBalancePaise)}) + held(${String(actual.heldBalancePaise)}) !== credit(${String(actual.lifetimeCreditPaise)}) - debit(${String(actual.lifetimeDebitPaise)})`,
    );
  }
  if (running.availableBalancePaise !== actual.availableBalancePaise) {
    discrepancies.push(
      `Available balance mismatch: ledger=${String(running.availableBalancePaise)}, wallet=${String(actual.availableBalancePaise)}`,
    );
  }
  if (running.heldBalancePaise !== actual.heldBalancePaise) {
    discrepancies.push(
      `Held balance mismatch: ledger=${String(running.heldBalancePaise)}, wallet=${String(actual.heldBalancePaise)}`,
    );
  }
  if (running.lifetimeCreditPaise !== actual.lifetimeCreditPaise) {
    discrepancies.push(
      `Lifetime credit mismatch: ledger=${String(running.lifetimeCreditPaise)}, wallet=${String(actual.lifetimeCreditPaise)}`,
    );
  }
  if (running.lifetimeDebitPaise !== actual.lifetimeDebitPaise) {
    discrepancies.push(
      `Lifetime debit mismatch: ledger=${String(running.lifetimeDebitPaise)}, wallet=${String(actual.lifetimeDebitPaise)}`,
    );
  }

  return {
    balanced: discrepancies.length === 0,
    entryCount: entries.length,
    expected: running,
    actual,
    discrepancies,
  };
}
