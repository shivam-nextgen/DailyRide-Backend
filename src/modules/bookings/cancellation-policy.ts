import type { BookingStatus } from '../../types/enums.js';
import { applyBasisPoints, paise, subtractPaise } from '../../utils/money.js';

export type CancellationTier = 'pending_free' | 'early_free' | 'mid_window' | 'late_window';

export interface PassengerCancellationPolicy {
  /** Free cancellation when cancelling at least this many minutes before departure (default 60). */
  freeCutoffMinutes: number;
  /** Mid-window threshold in minutes before departure (default 15). */
  midCutoffMinutes: number;
  /** Fee in basis points for mid-window cancellations (1000 = 10%). */
  midFeeBasisPoints: number;
  /** Fee in basis points for late cancellations (2500 = 25%). */
  lateFeeBasisPoints: number;
}

export const DEFAULT_PASSENGER_CANCELLATION_POLICY: PassengerCancellationPolicy = {
  freeCutoffMinutes: 60,
  midCutoffMinutes: 15,
  midFeeBasisPoints: 1_000,
  lateFeeBasisPoints: 2_500,
};

export interface PassengerCancellationDecision {
  tier: CancellationTier;
  minutesBeforeDeparture: number;
  feeBasisPoints: number;
  cancellationFeePaise: number;
  refundPaise: number;
}

/**
 * Computes passenger cancellation fee & refund in exact integer paise (BigInt half-up rounding).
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
