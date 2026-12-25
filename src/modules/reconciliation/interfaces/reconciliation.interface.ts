import type { Logger } from 'pino';
import type { WalletBalances, WalletLedgerEntryLike } from '@/modules/wallet/index.js';

/** Financial and capacity reconciliation domain identifiers. */
export type ReconciliationDomain =
  'wallet_ledger' | 'wallet_holds' | 'segment_capacity' | 'payments' | 'payouts';

/** Single reconciliation mismatch flagged by a periodic audit run. */
export interface ReconciliationDiscrepancy {
  domain: ReconciliationDomain;
  severity: 'high' | 'critical';
  entityId: string;
  code: string;
  message: string;
}

/** Per-domain totals for a reconciliation run. */
export interface DomainReconciliationSummary {
  domain: ReconciliationDomain;
  checkedCount: number;
  discrepancyCount: number;
  balanced: boolean;
}

/** Structured report emitted by `ReconciliationRunner.runAll`. */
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

/** Snapshot of a wallet's cached balances and ledger history for ledger reconciliation. */
export interface WalletSnapshotInput {
  walletId: string;
  balances: WalletBalances;
  entries: WalletLedgerEntryLike[];
}

/** Snapshot of a ride/booking wallet hold for hold balance reconciliation. */
export interface WalletHoldSnapshotInput {
  holdId: string;
  walletId: string;
  status: 'active' | 'settled' | 'released' | 'exception';
  estimatedFarePaise: number;
  releasedPaise: number;
  settledFarePaise: number;
}

/** Snapshot of a wallet's aggregate `heldBalancePaise` bucket. */
export interface WalletHeldTotalInput {
  walletId: string;
  heldBalancePaise: number;
  /** Optional active non-booking holds (e.g. pending driver payout holds). */
  otherActiveHoldPaise?: number | undefined;
}

/** Snapshot of a single ride segment capacity bin. */
export interface SegmentBinSnapshotInput {
  rideId: string;
  segmentIndex: number;
  totalSeats: number;
  availableSeats: number;
}

/** Snapshot of an active/held segment reservation across contiguous segments. */
export interface SegmentReservationSnapshotInput {
  reservationId: string;
  rideId: string;
  status: 'held' | 'confirmed' | 'released';
  seats: number;
  segmentIndexes: number[];
}

/** Snapshot of a captured gateway top-up payment and matching wallet credit count. */
export interface CapturedPaymentSnapshotInput {
  paymentId: string;
  amountPaise: number;
  ledgerCreditAmountPaise: number | null;
  ledgerMatchCount: number;
}

/** Snapshot of a payout state and matching wallet debit count. */
export interface PayoutSnapshotInput {
  payoutId: string;
  status: 'requested' | 'approved' | 'processing' | 'paid' | 'rejected' | 'failed';
  amountPaise: number;
  updatedAt: Date;
  ledgerDebitAmountPaise: number | null;
  ledgerMatchCount: number;
}

/** Snapshot loaders injected into `createReconciliationRunner`. */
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

/** Dependencies required to execute scheduled reconciliation checks. */
export interface ReconciliationRunnerDeps {
  sources: ReconciliationDataSources;
  onAlert: (report: ReconciliationReport) => Promise<void>;
  logger: Logger;
  clock?: () => Date;
  stuckPayoutThresholdMs?: number;
}

/** Service executing all five money and capacity reconciliation audits. */
export interface ReconciliationRunner {
  runAll(runId: string): Promise<ReconciliationReport>;
}
