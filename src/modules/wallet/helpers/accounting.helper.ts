import { AppError } from '@/errors/app-error.js';
import { applyBasisPoints, paise, subtractPaise, type Paise } from '@/utils/money.js';
import { computeLedgerDelta, type WalletBalances } from './ledger.helper.js';

/** Confirmed default platform commission (5.00% = 500 basis points). */
export const DEFAULT_PLATFORM_COMMISSION_BASIS_POINTS = 500;
export const MAX_BASIS_POINTS = 10_000;

/** Deterministic integer-paise split across commission, tax, and net driver earnings. */
export interface CommissionSplit {
  grossFarePaise: Paise;
  commissionBasisPoints: number;
  commissionPercent: number;
  commissionPaise: Paise;
  taxBasisPoints: number;
  taxPaise: Paise;
  driverNetEarningPaise: Paise;
}

/**
 * Deterministic integer-paise commission & tax split using BigInt half-up rounding.
 * Guarantees `commissionPaise + taxPaise + driverNetEarningPaise === grossFarePaise` for every
 * valid input (including 1-paisa amounts, 0%, and 100%).
 */
export function calculateCommissionSplit(input: {
  grossFarePaise: number;
  commissionBasisPoints?: number | undefined;
  taxBasisPoints?: number | undefined;
}): CommissionSplit {
  const gross = paise(input.grossFarePaise);
  const commissionBasisPoints =
    input.commissionBasisPoints ?? DEFAULT_PLATFORM_COMMISSION_BASIS_POINTS;
  const taxBasisPoints = input.taxBasisPoints ?? 0;

  if (
    !Number.isInteger(commissionBasisPoints) ||
    commissionBasisPoints < 0 ||
    commissionBasisPoints > MAX_BASIS_POINTS
  ) {
    throw new RangeError('commissionBasisPoints must be an integer between 0 and 10000');
  }
  if (
    !Number.isInteger(taxBasisPoints) ||
    taxBasisPoints < 0 ||
    taxBasisPoints > MAX_BASIS_POINTS
  ) {
    throw new RangeError('taxBasisPoints must be an integer between 0 and 10000');
  }
  if (commissionBasisPoints + taxBasisPoints > MAX_BASIS_POINTS) {
    throw new RangeError('commissionBasisPoints + taxBasisPoints cannot exceed 10000');
  }

  const commissionPaise = applyBasisPoints(gross, commissionBasisPoints);
  const rawTaxPaise = applyBasisPoints(gross, taxBasisPoints);
  // Protect against two half-up roundings summing 1 paisa over gross on tiny odd amounts.
  const maxAllowedTax = subtractPaise(gross, commissionPaise);
  const taxPaise = rawTaxPaise > maxAllowedTax ? maxAllowedTax : rawTaxPaise;
  const driverNetEarningPaise = subtractPaise(subtractPaise(gross, commissionPaise), taxPaise);

  return {
    grossFarePaise: gross,
    commissionBasisPoints,
    commissionPercent: commissionBasisPoints / 100,
    commissionPaise,
    taxBasisPoints,
    taxPaise,
    driverNetEarningPaise,
  };
}

export interface SettledBookingAccountingItem {
  bookingId: string;
  grossFarePaise: number;
  commissionPaise: number;
  taxPaise: number;
  driverNetEarningPaise: number;
}

export interface PlatformAccountingSummary {
  bookingCount: number;
  grossFarePaise: bigint;
  commissionPaise: bigint;
  taxPaise: bigint;
  driverNetEarningPaise: bigint;
  balanced: boolean;
}

/**
 * Aggregates settled booking splits using BigInt so million-ride accounting totals can never
 * overflow `Number.MAX_SAFE_INTEGER`.
 */
export function summarizePlatformAccounting(
  bookings: readonly SettledBookingAccountingItem[],
): PlatformAccountingSummary {
  let grossFarePaise = 0n;
  let commissionPaise = 0n;
  let taxPaise = 0n;
  let driverNetEarningPaise = 0n;

  for (const b of bookings) {
    grossFarePaise += BigInt(paise(b.grossFarePaise));
    commissionPaise += BigInt(paise(b.commissionPaise));
    taxPaise += BigInt(paise(b.taxPaise));
    driverNetEarningPaise += BigInt(paise(b.driverNetEarningPaise));
  }

  return {
    bookingCount: bookings.length,
    grossFarePaise,
    commissionPaise,
    taxPaise,
    driverNetEarningPaise,
    balanced: commissionPaise + taxPaise + driverNetEarningPaise === grossFarePaise,
  };
}

export interface LedgerBookingAmount {
  bookingId: string;
  amountPaise: number;
}

export interface ThreeWayReconciliationResult {
  balanced: boolean;
  summary: PlatformAccountingSummary;
  totalPassengerSettledPaise: bigint;
  totalDriverCreditedPaise: bigint;
  discrepancies: string[];
}

/**
 * Cross-checks settled bookings against passenger settlement ledger entries and driver earning
 * ledger entries to detect missing credits, duplicate credits, or split drift to the exact paisa.
 */
export function reconcileSettlementAccounting(input: {
  settledBookings: readonly SettledBookingAccountingItem[];
  passengerSettlements: readonly LedgerBookingAmount[];
  driverEarnings: readonly LedgerBookingAmount[];
}): ThreeWayReconciliationResult {
  const discrepancies: string[] = [];
  const summary = summarizePlatformAccounting(input.settledBookings);
  if (!summary.balanced) {
    discrepancies.push(
      `Booking split mismatch: gross=${summary.grossFarePaise.toString()} !== commission(${summary.commissionPaise.toString()}) + tax(${summary.taxPaise.toString()}) + driver(${summary.driverNetEarningPaise.toString()})`,
    );
  }

  const passengerByBooking = new Map<string, bigint>();
  let totalPassengerSettledPaise = 0n;
  for (const entry of input.passengerSettlements) {
    const amt = BigInt(paise(entry.amountPaise));
    totalPassengerSettledPaise += amt;
    passengerByBooking.set(entry.bookingId, (passengerByBooking.get(entry.bookingId) ?? 0n) + amt);
  }

  const driverByBooking = new Map<string, bigint>();
  let totalDriverCreditedPaise = 0n;
  for (const entry of input.driverEarnings) {
    const amt = BigInt(paise(entry.amountPaise));
    totalDriverCreditedPaise += amt;
    driverByBooking.set(entry.bookingId, (driverByBooking.get(entry.bookingId) ?? 0n) + amt);
  }

  const seenBookings = new Set<string>();
  for (const b of input.settledBookings) {
    seenBookings.add(b.bookingId);
    const pSettled = passengerByBooking.get(b.bookingId) ?? 0n;
    const dCredited = driverByBooking.get(b.bookingId) ?? 0n;

    if (pSettled !== BigInt(b.grossFarePaise)) {
      discrepancies.push(
        `Booking ${b.bookingId}: passenger settled ${pSettled.toString()} !== gross fare ${String(b.grossFarePaise)}`,
      );
    }
    if (dCredited !== BigInt(b.driverNetEarningPaise)) {
      discrepancies.push(
        `Booking ${b.bookingId}: driver credited ${dCredited.toString()} !== net earning ${String(b.driverNetEarningPaise)}`,
      );
    }
  }

  for (const bookingId of passengerByBooking.keys()) {
    if (!seenBookings.has(bookingId)) {
      discrepancies.push(`Orphan passenger settlement ledger entry for booking ${bookingId}`);
    }
  }
  for (const bookingId of driverByBooking.keys()) {
    if (!seenBookings.has(bookingId)) {
      discrepancies.push(`Orphan driver earning ledger entry for booking ${bookingId}`);
    }
  }

  if (
    totalPassengerSettledPaise !==
    summary.commissionPaise + summary.taxPaise + totalDriverCreditedPaise
  ) {
    discrepancies.push(
      `Three-way conservation mismatch: passenger=${totalPassengerSettledPaise.toString()} !== commission(${summary.commissionPaise.toString()}) + tax(${summary.taxPaise.toString()}) + driver(${totalDriverCreditedPaise.toString()})`,
    );
  }

  return {
    balanced: discrepancies.length === 0,
    summary,
    totalPassengerSettledPaise,
    totalDriverCreditedPaise,
    discrepancies,
  };
}

export interface AdjustmentPlan {
  type: 'credit' | 'debit';
  source: 'adjustment';
  amountPaise: Paise;
  reason: string;
  nextBalances: WalletBalances;
}

/**
 * Validates and previews an audited admin wallet adjustment before writing through the
 * append-only ledger (never mutates balances directly).
 */
export function prepareLedgerAdjustment(input: {
  currentBalances: WalletBalances;
  direction: 'credit' | 'debit';
  amountPaise: number;
  reason: string;
}): AdjustmentPlan {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new AppError('VALIDATION_ERROR', 'Adjustment reason must be 3 to 500 characters');
  }
  const nextBalances = computeLedgerDelta(
    input.currentBalances,
    input.direction,
    input.amountPaise,
  );
  return {
    type: input.direction,
    source: 'adjustment',
    amountPaise: paise(input.amountPaise),
    reason,
    nextBalances,
  };
}
