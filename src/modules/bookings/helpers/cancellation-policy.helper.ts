import type { BookingStatus } from '@/types/enums.js';
import { applyBasisPoints, paise, subtractPaise } from '@/utils/money.js';
import type {
  CancellationTier,
  PassengerCancellationDecision,
  PassengerCancellationPolicy,
} from '../interfaces/bookings.interface.js';

/** Default tiered passenger cancellation fee policy. */
export const DEFAULT_PASSENGER_CANCELLATION_POLICY: PassengerCancellationPolicy = {
  freeCutoffMinutes: 60,
  midCutoffMinutes: 15,
  midFeeBasisPoints: 1_000,
  lateFeeBasisPoints: 2_500,
};

/**
 * Computes passenger cancellation fee and refund in exact integer paise (BigInt half-up rounding).
 * Always satisfies `cancellationFeePaise + refundPaise === heldFarePaise`.
 */
export function calculatePassengerCancellation(input: {
  status: BookingStatus;
  departureAt: Date;
  now: Date;
  heldFarePaise: number;
  policy?: PassengerCancellationPolicy;
}): PassengerCancellationDecision {
  const policy = input.policy ?? DEFAULT_PASSENGER_CANCELLATION_POLICY;
  const held = paise(input.heldFarePaise);
  const minutesBeforeDeparture = (input.departureAt.getTime() - input.now.getTime()) / 60_000;

  if (input.status === 'pending' || input.status === 'awaiting_driver') {
    return {
      tier: 'pending_free',
      minutesBeforeDeparture,
      feeBasisPoints: 0,
      cancellationFeePaise: 0,
      refundPaise: held,
    };
  }

  let tier: CancellationTier;
  let feeBasisPoints: number;
  if (minutesBeforeDeparture >= policy.freeCutoffMinutes) {
    tier = 'early_free';
    feeBasisPoints = 0;
  } else if (minutesBeforeDeparture >= policy.midCutoffMinutes) {
    tier = 'mid_window';
    feeBasisPoints = policy.midFeeBasisPoints;
  } else {
    tier = 'late_window';
    feeBasisPoints = policy.lateFeeBasisPoints;
  }

  const cancellationFeePaise = applyBasisPoints(held, feeBasisPoints);
  const refundPaise = subtractPaise(held, cancellationFeePaise);

  return {
    tier,
    minutesBeforeDeparture,
    feeBasisPoints,
    cancellationFeePaise,
    refundPaise,
  };
}
