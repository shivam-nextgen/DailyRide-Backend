import type { Currency } from '@/types/enums.js';
import { systemClock, type Clock } from '@/utils/date.js';
import {
  applyBasisPoints,
  maxPaise,
  mulDivRound,
  paise,
  subtractPaise,
  type Paise,
} from '@/utils/money.js';

/** Version of the segment fare calculation algorithm stored on immutable booking snapshots. */
export const SEGMENT_PRICING_VERSION = 1;

/** Input parameters required to calculate an exact integer-paise segment fare quote. */
export interface FareQuoteInput {
  /** Driver's published full-route price per seat, in integer paise. */
  fullRoutePricePerSeatPaise: number;
  /** Canonical full-route distance (meters) stored on the ride. */
  canonicalDistanceMeters: number;
  /** Travelled segment distance (meters) from route matching. */
  segmentDistanceMeters: number;
  /** Number of requested passenger seats (1..8). */
  seats: number;
  /** Ride's frozen minimum fare per passenger seat, in integer paise. */
  minimumFarePerSeatPaise: number;
  /** Ride's frozen platform commission in basis points (500 = 5.00%). */
  commissionBasisPoints: number;
  /** Currency code (INR). */
  currency: Currency;
  /** Ride's frozen cityConfig version (for auditability). */
  cityConfigVersion: number;
  clock?: Clock;
}

/** Exact integer-paise fare split snapshot produced by `calculateSegmentFareQuote`. */
export interface FareQuoteSnapshot {
  fullRoutePricePerSeatPaise: Paise;
  /** Informational ratio `segmentDistanceMeters / canonicalDistanceMeters` in `(0, 1]`. */
  segmentFraction: number;
  segmentDistanceMeters: number;
  canonicalDistanceMeters: number;
  seats: number;
  rawFarePaise: Paise;
  minimumFarePerSeatPaise: Paise;
  minimumFareTotalPaise: Paise;
  minimumFareApplied: boolean;
  farePaise: Paise;
  commissionBasisPoints: number;
  commissionPercent: number;
  commissionPaise: Paise;
  /** Tax remains 0 until CA/tax policy is finalised. */
  taxPaise: Paise;
  driverEarningPaise: Paise;
  totalPassengerPayablePaise: Paise;
  currency: Currency;
  cityConfigVersion: number;
  pricingVersion: number;
  calculatedAt: Date;
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
}

/**
 * Computes an exact, deterministic segment fare quote in integer paise.
 *
 * Uses `mulDivRound` (BigInt rational arithmetic, half-up rounding) on
 * `segmentDistanceMeters / canonicalDistanceMeters` instead of floating-point fractions, so there
 * is never floating-point drift and `farePaise === commissionPaise + taxPaise + driverEarningPaise`
 * always holds.
 */
export function calculateSegmentFareQuote(input: FareQuoteInput): FareQuoteSnapshot {
  const fullRoutePrice = paise(input.fullRoutePricePerSeatPaise);
  const minimumPerSeat = paise(input.minimumFarePerSeatPaise);
  assertPositiveInt(input.canonicalDistanceMeters, 'canonicalDistanceMeters');
  assertPositiveInt(input.segmentDistanceMeters, 'segmentDistanceMeters');
  assertPositiveInt(input.seats, 'seats');
  assertPositiveInt(input.cityConfigVersion, 'cityConfigVersion');

  if (input.segmentDistanceMeters > input.canonicalDistanceMeters) {
    throw new RangeError('segmentDistanceMeters cannot exceed canonicalDistanceMeters');
  }
  if (
    !Number.isInteger(input.commissionBasisPoints) ||
    input.commissionBasisPoints < 0 ||
    input.commissionBasisPoints > 10_000
  ) {
    throw new RangeError('commissionBasisPoints must be an integer between 0 and 10000');
  }

  const fullFareAllSeats = BigInt(fullRoutePrice) * BigInt(input.seats);
  const minimumTotalBig = BigInt(minimumPerSeat) * BigInt(input.seats);
  if (
    fullFareAllSeats > BigInt(Number.MAX_SAFE_INTEGER) ||
    minimumTotalBig > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new RangeError('Fare amount exceeds safe integer range');
  }

  const rawFarePaise = mulDivRound(
    Number(fullFareAllSeats),
    input.segmentDistanceMeters,
    input.canonicalDistanceMeters,
  );
  const minimumFareTotalPaise = paise(Number(minimumTotalBig));
  const farePaise = maxPaise(minimumFareTotalPaise, rawFarePaise);
  const commissionPaise = applyBasisPoints(farePaise, input.commissionBasisPoints);
  const taxPaise = paise(0);
  const driverEarningPaise = subtractPaise(subtractPaise(farePaise, commissionPaise), taxPaise);

  const clock = input.clock ?? systemClock;
  return {
    fullRoutePricePerSeatPaise: fullRoutePrice,
    segmentFraction: input.segmentDistanceMeters / input.canonicalDistanceMeters,
    segmentDistanceMeters: input.segmentDistanceMeters,
    canonicalDistanceMeters: input.canonicalDistanceMeters,
    seats: input.seats,
    rawFarePaise,
    minimumFarePerSeatPaise: minimumPerSeat,
    minimumFareTotalPaise,
    minimumFareApplied: rawFarePaise < minimumFareTotalPaise,
    farePaise,
    commissionBasisPoints: input.commissionBasisPoints,
    commissionPercent: input.commissionBasisPoints / 100,
    commissionPaise,
    taxPaise,
    driverEarningPaise,
    totalPassengerPayablePaise: farePaise,
    currency: input.currency,
    cityConfigVersion: input.cityConfigVersion,
    pricingVersion: SEGMENT_PRICING_VERSION,
    calculatedAt: clock.now(),
  };
}
