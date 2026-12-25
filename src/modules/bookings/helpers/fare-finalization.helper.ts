import { AppError } from '@/errors/app-error.js';
import { SEGMENT_PRICING_VERSION } from '@/modules/rides/index.js';
import { systemClock, type Clock } from '@/utils/date.js';
import { applyBasisPoints, maxPaise, mulDivRound, paise, subtractPaise } from '@/utils/money.js';
import type { FareSnapshot } from '../models/booking-subschemas.js';

/** Minimum measured drop distance allowed when finalizing a booking fare (meters). */
export const MIN_ACTUAL_DISTANCE_METERS = 100;
/** Maximum measured drop distance allowed when finalizing a booking fare (meters). */
export const MAX_ACTUAL_DISTANCE_METERS = 200_000;

/**
 * Computes the final segment fare snapshot in exact integer paise using the booking's **frozen**
 * pricing terms (`fullRoutePricePerSeatPaise`, `minimumFarePaise`, `commissionBasisPoints`,
 * `cityConfigVersion`). Supports actual distances above the canonical distance cleanly without
 * throwing so settlement can flag `aboveHoldPaise > 0` as a `settlement_exception` rather than overdrawing.
 */
export function calculateFinalFareSnapshot(input: {
  quoted: FareSnapshot;
  actualDistanceMeters: number;
  clock?: Clock;
}): { snapshot: FareSnapshot; unusedHoldPaise: number; aboveHoldPaise: number } {
  const { quoted, actualDistanceMeters } = input;
  if (
    !Number.isSafeInteger(actualDistanceMeters) ||
    actualDistanceMeters < MIN_ACTUAL_DISTANCE_METERS ||
    actualDistanceMeters > MAX_ACTUAL_DISTANCE_METERS
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      `actualDistanceMeters must be an integer between ${String(MIN_ACTUAL_DISTANCE_METERS)} and ${String(MAX_ACTUAL_DISTANCE_METERS)}`,
    );
  }

  const clock = input.clock ?? systemClock;
  const fullFareAllSeats = BigInt(quoted.fullRoutePricePerSeatPaise) * BigInt(quoted.seats);
  const rawFarePaise = mulDivRound(
    Number(fullFareAllSeats),
    actualDistanceMeters,
    quoted.canonicalDistanceMeters,
  );
  const minimumTotalPaise = paise(quoted.minimumFarePaise);
  const farePaise = maxPaise(minimumTotalPaise, rawFarePaise);
  const commissionPaise = applyBasisPoints(farePaise, quoted.commissionBasisPoints);
  const taxPaise = paise(0);
  const driverEarningPaise = subtractPaise(subtractPaise(farePaise, commissionPaise), taxPaise);

  const heldFarePaise = quoted.totalPassengerPayablePaise;
  const unusedHoldPaise = Math.max(0, heldFarePaise - farePaise);
  const aboveHoldPaise = Math.max(0, farePaise - heldFarePaise);

  const snapshot: FareSnapshot = {
    fullRoutePricePerSeatPaise: quoted.fullRoutePricePerSeatPaise,
    segmentFraction: actualDistanceMeters / quoted.canonicalDistanceMeters,
    segmentDistanceMeters: actualDistanceMeters,
    canonicalDistanceMeters: quoted.canonicalDistanceMeters,
    seats: quoted.seats,
    rawFarePaise,
    minimumFarePaise: quoted.minimumFarePaise,
    minimumFareApplied: rawFarePaise < minimumTotalPaise,
    farePaise,
    commissionBasisPoints: quoted.commissionBasisPoints,
    commissionPercent: quoted.commissionPercent,
    commissionPaise,
    taxPaise,
    driverEarningPaise,
    totalPassengerPayablePaise: farePaise,
    currency: quoted.currency,
    cityConfigVersion: quoted.cityConfigVersion,
    pricingVersion: SEGMENT_PRICING_VERSION,
    calculatedAt: clock.now(),
  };

  return { snapshot, unusedHoldPaise, aboveHoldPaise };
}
