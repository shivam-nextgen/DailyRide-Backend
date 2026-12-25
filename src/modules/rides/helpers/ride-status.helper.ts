import type { RideStatus } from '@/types/enums.js';

/**
 * Permitted lifecycle transitions for a published ride (`rides.status`).
 *
 *   scheduled -> paused | full | started | cancelled | expired
 *   paused    -> scheduled | cancelled | expired
 *   full      -> scheduled | started | cancelled | expired
 *   started   -> completed | cancelled
 *   completed -> (terminal)
 *   cancelled -> (terminal)
 *   expired   -> (terminal)
 */
export const RIDE_TRANSITIONS: Readonly<Record<RideStatus, readonly RideStatus[]>> = {
  scheduled: ['paused', 'full', 'started', 'cancelled', 'expired'],
  paused: ['scheduled', 'cancelled', 'expired'],
  full: ['scheduled', 'started', 'cancelled', 'expired'],
  started: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
  expired: [],
};

/** Statuses in which a driver may edit non-route ride fields. */
export const EDITABLE_RIDE_STATUSES: readonly RideStatus[] = ['scheduled', 'paused'];

/** Statuses that block the driver from publishing another overlapping ride. */
export const OVERLAP_BLOCKING_RIDE_STATUSES: readonly RideStatus[] = [
  'scheduled',
  'paused',
  'full',
  'started',
];

/** Terminal statuses from which no further transitions are allowed. */
export const TERMINAL_RIDE_STATUSES: readonly RideStatus[] = ['completed', 'cancelled', 'expired'];

/** Returns true when transitioning from `from` to `to` is valid. */
export function canTransitionRide(from: RideStatus, to: RideStatus): boolean {
  return RIDE_TRANSITIONS[from].includes(to);
}

/** Returns all ride statuses that can transition directly into `to`. */
export function allowedRidePredecessors(to: RideStatus): RideStatus[] {
  return (Object.keys(RIDE_TRANSITIONS) as RideStatus[]).filter((from) =>
    canTransitionRide(from, to),
  );
}

/** Returns true when a ride in `status` permits non-route attribute edits. */
export function isEditableRideStatus(status: RideStatus): boolean {
  return EDITABLE_RIDE_STATUSES.includes(status);
}

/** Returns true when `status` is terminal and admits no further transitions. */
export function isTerminalRideStatus(status: RideStatus): boolean {
  return TERMINAL_RIDE_STATUSES.includes(status);
}
