import { reconcileWalletLedger } from '@/modules/wallet/index.js';
import type {
  CapturedPaymentSnapshotInput,
  DomainReconciliationSummary,
  PayoutSnapshotInput,
  ReconciliationDiscrepancy,
  ReconciliationReport,
  ReconciliationRunner,
  ReconciliationRunnerDeps,
  SegmentBinSnapshotInput,
  SegmentReservationSnapshotInput,
  WalletHeldTotalInput,
  WalletHoldSnapshotInput,
  WalletSnapshotInput,
} from '../interfaces/reconciliation.interface.js';

/** Default threshold (6 hours) before a `processing` payout is flagged as stuck. */
export const DEFAULT_STUCK_PAYOUT_THRESHOLD_MS = 6 * 3600 * 1_000;

/** Reconciles each wallet's stored balance buckets against its append-only ledger entries. */
export function reconcileWallets(wallets: readonly WalletSnapshotInput[]): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const wallet of wallets) {
    const result = reconcileWalletLedger(wallet.balances, wallet.entries);
    if (!result.balanced) {
      for (const issue of result.discrepancies) {
        discrepancies.push({
          domain: 'wallet_ledger',
          severity: 'critical',
          entityId: wallet.walletId,
          code: 'WALLET_LEDGER_MISMATCH',
          message: issue,
        });
      }
    }
  }
  return {
    summary: {
      domain: 'wallet_ledger',
      checkedCount: wallets.length,
      discrepancyCount: discrepancies.length,
      balanced: discrepancies.length === 0,
    },
    discrepancies,
  };
}

/** Reconciles active wallet hold remainders (`BigInt` exact math) against `heldBalancePaise`. */
export function reconcileWalletHolds(
  holds: readonly WalletHoldSnapshotInput[],
  walletTotals: readonly WalletHeldTotalInput[],
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const expectedHeldByWallet = new Map<string, bigint>();

  for (const hold of holds) {
    const consumed = BigInt(hold.releasedPaise) + BigInt(hold.settledFarePaise);
    const estimated = BigInt(hold.estimatedFarePaise);
    if (hold.estimatedFarePaise < 0 || hold.releasedPaise < 0 || hold.settledFarePaise < 0) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: hold.holdId,
        code: 'HOLD_NEGATIVE_AMOUNT',
        message: 'Wallet hold contains a negative paise value',
      });
      continue;
    }
    if (consumed > estimated) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: hold.holdId,
        code: 'HOLD_OVER_CONSUMED',
        message: `released (${String(hold.releasedPaise)}) + settled (${String(hold.settledFarePaise)}) exceeds estimated (${String(hold.estimatedFarePaise)})`,
      });
      continue;
    }
    if (hold.status === 'active') {
      const remaining = estimated - consumed;
      expectedHeldByWallet.set(
        hold.walletId,
        (expectedHeldByWallet.get(hold.walletId) ?? 0n) + remaining,
      );
    }
  }

  for (const total of walletTotals) {
    const expected =
      (expectedHeldByWallet.get(total.walletId) ?? 0n) + BigInt(total.otherActiveHoldPaise ?? 0);
    const actual = BigInt(total.heldBalancePaise);
    if (expected !== actual) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: total.walletId,
        code: 'WALLET_HELD_BUCKET_MISMATCH',
        message: `Expected heldBalancePaise=${expected.toString()}, actual=${actual.toString()}`,
      });
    }
  }

  return {
    summary: {
      domain: 'wallet_holds',
      checkedCount: holds.length + walletTotals.length,
      discrepancyCount: discrepancies.length,
      balanced: discrepancies.length === 0,
    },
    discrepancies,
  };
}

/** Reconciles ride segment seat bin availability against active (`held` / `confirmed`) reservations. */
export function reconcileSegmentCapacity(
  bins: readonly SegmentBinSnapshotInput[],
  reservations: readonly SegmentReservationSnapshotInput[],
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const reservedByBin = new Map<string, number>();

  for (const reservation of reservations) {
    if (reservation.status === 'released') continue;
    for (const segIdx of reservation.segmentIndexes) {
      const key = `${reservation.rideId}:${String(segIdx)}`;
      reservedByBin.set(key, (reservedByBin.get(key) ?? 0) + reservation.seats);
    }
  }

  for (const bin of bins) {
    const key = `${bin.rideId}:${String(bin.segmentIndex)}`;
    if (bin.availableSeats < 0 || bin.availableSeats > bin.totalSeats) {
      discrepancies.push({
        domain: 'segment_capacity',
        severity: 'critical',
        entityId: key,
        code: 'CAPACITY_OUT_OF_BOUNDS',
        message: `availableSeats=${String(bin.availableSeats)} outside [0, ${String(bin.totalSeats)}]`,
      });
      continue;
    }
    const actualReserved = bin.totalSeats - bin.availableSeats;
    const expectedReserved = reservedByBin.get(key) ?? 0;
    if (actualReserved !== expectedReserved) {
      discrepancies.push({
        domain: 'segment_capacity',
        severity: 'critical',
        entityId: key,
        code: 'CAPACITY_RESERVATION_MISMATCH',
        message: `Bin shows ${String(actualReserved)} reserved seats but active reservations sum to ${String(expectedReserved)}`,
      });
    }
  }

  return {
    summary: {
      domain: 'segment_capacity',
      checkedCount: bins.length,
      discrepancyCount: discrepancies.length,
      balanced: discrepancies.length === 0,
    },
    discrepancies,
  };
}

/** Reconciles captured Razorpay top-up payments against 1:1 wallet credit ledger entries. */
export function reconcilePayments(payments: readonly CapturedPaymentSnapshotInput[]): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const payment of payments) {
    if (payment.ledgerMatchCount === 0 || payment.ledgerCreditAmountPaise === null) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: payment.paymentId,
        code: 'CAPTURED_PAYMENT_MISSING_CREDIT',
        message: 'Captured payment has no matching wallet credit ledger entry',
      });
    } else if (payment.ledgerMatchCount > 1) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: payment.paymentId,
        code: 'CAPTURED_PAYMENT_DUPLICATE_CREDIT',
        message: `Captured payment has ${String(payment.ledgerMatchCount)} matching ledger credits`,
      });
    } else if (payment.ledgerCreditAmountPaise !== payment.amountPaise) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: payment.paymentId,
        code: 'CAPTURED_PAYMENT_AMOUNT_MISMATCH',
        message: `Payment amount=${String(payment.amountPaise)} does not match ledger credit=${String(payment.ledgerCreditAmountPaise)}`,
      });
    }
  }
  return {
    summary: {
      domain: 'payments',
      checkedCount: payments.length,
      discrepancyCount: discrepancies.length,
      balanced: discrepancies.length === 0,
    },
    discrepancies,
  };
}

/** Reconciles paid and long-processing payouts against wallet debit ledger entries. */
export function reconcilePayouts(
  payouts: readonly PayoutSnapshotInput[],
  now: Date,
  stuckThresholdMs = DEFAULT_STUCK_PAYOUT_THRESHOLD_MS,
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const payout of payouts) {
    if (payout.status === 'paid') {
      if (payout.ledgerMatchCount === 0 || payout.ledgerDebitAmountPaise === null) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: payout.payoutId,
          code: 'PAID_PAYOUT_MISSING_LEDGER',
          message: 'Paid payout has no matching wallet settlement/debit entry',
        });
      } else if (payout.ledgerMatchCount > 1) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: payout.payoutId,
          code: 'PAID_PAYOUT_DUPLICATE_LEDGER',
          message: `Paid payout has ${String(payout.ledgerMatchCount)} matching ledger entries`,
        });
      } else if (payout.ledgerDebitAmountPaise !== payout.amountPaise) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: payout.payoutId,
          code: 'PAID_PAYOUT_AMOUNT_MISMATCH',
          message: `Payout amount=${String(payout.amountPaise)} does not match ledger debit=${String(payout.ledgerDebitAmountPaise)}`,
        });
      }
    } else if (payout.status === 'processing') {
      const ageMs = now.getTime() - payout.updatedAt.getTime();
      if (ageMs > stuckThresholdMs) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'high',
          entityId: payout.payoutId,
          code: 'PAYOUT_STUCK_PROCESSING',
          message: `Payout has been stuck in processing for ${String(Math.round(ageMs / 60_000))} minutes`,
        });
      }
    }
  }
  return {
    summary: {
      domain: 'payouts',
      checkedCount: payouts.length,
      discrepancyCount: discrepancies.length,
      balanced: discrepancies.length === 0,
    },
    discrepancies,
  };
}

/**
 * Creates the orchestrator running all five reconciliation domains (wallets, holds,
 * segment capacity, payments, payouts) and emitting alerts when discrepancies occur.
 */
export function createReconciliationRunner(deps: ReconciliationRunnerDeps): ReconciliationRunner {
  const now = deps.clock ?? (() => new Date());

  return {
    async runAll(runId) {
      const started = now();
      const [wallets, holdData, capacityData, payments, payouts] = await Promise.all([
        deps.sources.loadWallets(),
        deps.sources.loadHolds(),
        deps.sources.loadCapacity(),
        deps.sources.loadCapturedPayments(),
        deps.sources.loadPayouts(),
      ]);

      const results = [
        reconcileWallets(wallets),
        reconcileWalletHolds(holdData.holds, holdData.walletTotals),
        reconcileSegmentCapacity(capacityData.bins, capacityData.reservations),
        reconcilePayments(payments),
        reconcilePayouts(payouts, started, deps.stuckPayoutThresholdMs),
      ];

      const finished = now();
      const discrepancies = results.flatMap((result) => result.discrepancies);
      const report: ReconciliationReport = {
        runId,
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: Math.max(0, finished.getTime() - started.getTime()),
        balanced: discrepancies.length === 0,
        totalDiscrepancies: discrepancies.length,
        summaries: results.map((result) => result.summary),
        discrepancies,
      };

      if (report.balanced) {
        deps.logger.info(
          { runId, durationMs: report.durationMs, summaries: report.summaries },
          'Reconciliation run completed cleanly',
        );
      } else {
        deps.logger.error(
          {
            runId,
            durationMs: report.durationMs,
            totalDiscrepancies: report.totalDiscrepancies,
            summaries: report.summaries,
          },
          'Reconciliation discrepancies detected',
        );
        await deps.onAlert(report);
      }

      return report;
    },
  };
}
