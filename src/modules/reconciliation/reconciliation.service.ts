import type { Logger } from 'pino';
import {
  reconcileWalletLedger,
  type WalletBalances,
  type WalletLedgerEntryLike,
} from '@/modules/wallet/index.js';

export type ReconciliationDomain =
  'wallet_ledger' | 'wallet_holds' | 'segment_capacity' | 'payments' | 'payouts';

export interface ReconciliationDiscrepancy {
  domain: ReconciliationDomain;
  severity: 'high' | 'critical';
  entityId: string;
  code: string;
  message: string;
}

export interface DomainReconciliationSummary {
  domain: ReconciliationDomain;
  checkedCount: number;
  discrepancyCount: number;
  balanced: boolean;
}

export interface ReconciliationReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  balanced: boolean;
  totalDiscrepancies: number;
  summaries: DomainReconciliationSummary[];
  discrepancies: ReconciliationDiscrepancy[];
}

export interface WalletSnapshotInput {
  walletId: string;
  balances: WalletBalances;
  entries: WalletLedgerEntryLike[];
}

export interface WalletHoldSnapshotInput {
  holdId: string;
  walletId: string;
  status: 'active' | 'settled' | 'released' | 'exception';
  estimatedFarePaise: number;
  releasedPaise: number;
  settledFarePaise: number;
}

export interface WalletHeldTotalInput {
  walletId: string;
  heldBalancePaise: number;
  /** Optional active non-booking holds (e.g., pending driver payout holds). */
  otherActiveHoldPaise?: number | undefined;
}

export interface SegmentBinSnapshotInput {
  rideId: string;
  segmentIndex: number;
  totalSeats: number;
  availableSeats: number;
}

export interface SegmentReservationSnapshotInput {
  reservationId: string;
  rideId: string;
  status: 'held' | 'confirmed' | 'released';
  seats: number;
  segmentIndexes: number[];
}

export interface CapturedPaymentSnapshotInput {
  paymentId: string;
  amountPaise: number;
  ledgerCreditAmountPaise: number | null;
  ledgerMatchCount: number;
}

export interface PayoutSnapshotInput {
  payoutId: string;
  status: 'requested' | 'approved' | 'processing' | 'paid' | 'rejected' | 'failed';
  amountPaise: number;
  updatedAt: Date;
  ledgerDebitAmountPaise: number | null;
  ledgerMatchCount: number;
}

export const DEFAULT_STUCK_PAYOUT_THRESHOLD_MS = 6 * 3600 * 1_000;

export function reconcileWallets(wallets: readonly WalletSnapshotInput[]): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const w of wallets) {
    const res = reconcileWalletLedger(w.balances, w.entries);
    if (!res.balanced) {
      for (const issue of res.discrepancies) {
        discrepancies.push({
          domain: 'wallet_ledger',
          severity: 'critical',
          entityId: w.walletId,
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

export function reconcileWalletHolds(
  holds: readonly WalletHoldSnapshotInput[],
  walletTotals: readonly WalletHeldTotalInput[],
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const expectedHeldByWallet = new Map<string, bigint>();

  for (const h of holds) {
    const consumed = BigInt(h.releasedPaise) + BigInt(h.settledFarePaise);
    const estimated = BigInt(h.estimatedFarePaise);
    if (h.estimatedFarePaise < 0 || h.releasedPaise < 0 || h.settledFarePaise < 0) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: h.holdId,
        code: 'HOLD_NEGATIVE_AMOUNT',
        message: 'Wallet hold contains a negative paise value',
      });
      continue;
    }
    if (consumed > estimated) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: h.holdId,
        code: 'HOLD_OVER_CONSUMED',
        message: `released (${String(h.releasedPaise)}) + settled (${String(h.settledFarePaise)}) exceeds estimated (${String(h.estimatedFarePaise)})`,
      });
      continue;
    }
    if (h.status === 'active') {
      const remaining = estimated - consumed;
      expectedHeldByWallet.set(
        h.walletId,
        (expectedHeldByWallet.get(h.walletId) ?? 0n) + remaining,
      );
    }
  }

  for (const wt of walletTotals) {
    const expected =
      (expectedHeldByWallet.get(wt.walletId) ?? 0n) + BigInt(wt.otherActiveHoldPaise ?? 0);
    const actual = BigInt(wt.heldBalancePaise);
    if (expected !== actual) {
      discrepancies.push({
        domain: 'wallet_holds',
        severity: 'critical',
        entityId: wt.walletId,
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

export function reconcileSegmentCapacity(
  bins: readonly SegmentBinSnapshotInput[],
  reservations: readonly SegmentReservationSnapshotInput[],
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const reservedByBin = new Map<string, number>();

  for (const r of reservations) {
    if (r.status === 'released') continue;
    for (const segIdx of r.segmentIndexes) {
      const key = `${r.rideId}:${String(segIdx)}`;
      reservedByBin.set(key, (reservedByBin.get(key) ?? 0) + r.seats);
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

export function reconcilePayments(payments: readonly CapturedPaymentSnapshotInput[]): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const p of payments) {
    if (p.ledgerMatchCount === 0 || p.ledgerCreditAmountPaise === null) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: p.paymentId,
        code: 'CAPTURED_PAYMENT_MISSING_CREDIT',
        message: 'Captured payment has no matching wallet credit ledger entry',
      });
    } else if (p.ledgerMatchCount > 1) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: p.paymentId,
        code: 'CAPTURED_PAYMENT_DUPLICATE_CREDIT',
        message: `Captured payment has ${String(p.ledgerMatchCount)} matching ledger credits`,
      });
    } else if (p.ledgerCreditAmountPaise !== p.amountPaise) {
      discrepancies.push({
        domain: 'payments',
        severity: 'critical',
        entityId: p.paymentId,
        code: 'CAPTURED_PAYMENT_AMOUNT_MISMATCH',
        message: `Payment amount=${String(p.amountPaise)} does not match ledger credit=${String(p.ledgerCreditAmountPaise)}`,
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

export function reconcilePayouts(
  payouts: readonly PayoutSnapshotInput[],
  now: Date,
  stuckThresholdMs = DEFAULT_STUCK_PAYOUT_THRESHOLD_MS,
): {
  summary: DomainReconciliationSummary;
  discrepancies: ReconciliationDiscrepancy[];
} {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  for (const p of payouts) {
    if (p.status === 'paid') {
      if (p.ledgerMatchCount === 0 || p.ledgerDebitAmountPaise === null) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: p.payoutId,
          code: 'PAID_PAYOUT_MISSING_LEDGER',
          message: 'Paid payout has no matching wallet settlement/debit entry',
        });
      } else if (p.ledgerMatchCount > 1) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: p.payoutId,
          code: 'PAID_PAYOUT_DUPLICATE_LEDGER',
          message: `Paid payout has ${String(p.ledgerMatchCount)} matching ledger entries`,
        });
      } else if (p.ledgerDebitAmountPaise !== p.amountPaise) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'critical',
          entityId: p.payoutId,
          code: 'PAID_PAYOUT_AMOUNT_MISMATCH',
          message: `Payout amount=${String(p.amountPaise)} does not match ledger debit=${String(p.ledgerDebitAmountPaise)}`,
        });
      }
    } else if (p.status === 'processing') {
      const ageMs = now.getTime() - p.updatedAt.getTime();
      if (ageMs > stuckThresholdMs) {
        discrepancies.push({
          domain: 'payouts',
          severity: 'high',
          entityId: p.payoutId,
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

export interface ReconciliationDataSources {
  loadWallets(): Promise<WalletSnapshotInput[]>;
  loadHolds(): Promise<{
    holds: WalletHoldSnapshotInput[];
    walletTotals: WalletHeldTotalInput[];
  }>;
  loadCapacity(): Promise<{
    bins: SegmentBinSnapshotInput[];
    reservations: SegmentReservationSnapshotInput[];
  }>;
  loadCapturedPayments(): Promise<CapturedPaymentSnapshotInput[]>;
  loadPayouts(): Promise<PayoutSnapshotInput[]>;
}

export interface ReconciliationRunnerDeps {
  sources: ReconciliationDataSources;
  onAlert: (report: ReconciliationReport) => Promise<void>;
  logger: Logger;
  clock?: () => Date;
  stuckPayoutThresholdMs?: number;
}

/**
 * Orchestrates all 5 daily/periodic reconciliation checks (wallets, holds, segment capacity,
 * payments, payouts), logs compact summary metrics, and triggers `onAlert` whenever any
 * discrepancy is detected. Safe to schedule via BullMQ (G06) with a deterministic jobId.
 */
export function createReconciliationRunner(deps: ReconciliationRunnerDeps) {
  const now = deps.clock ?? (() => new Date());

  return {
    async runAll(runId: string): Promise<ReconciliationReport> {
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
      const discrepancies = results.flatMap((r) => r.discrepancies);
      const report: ReconciliationReport = {
        runId,
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: Math.max(0, finished.getTime() - started.getTime()),
        balanced: discrepancies.length === 0,
        totalDiscrepancies: discrepancies.length,
        summaries: results.map((r) => r.summary),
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
