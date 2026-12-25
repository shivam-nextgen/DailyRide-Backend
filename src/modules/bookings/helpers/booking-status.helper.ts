import type { BookingStatus } from '@/types/enums.js';

/** Permitted forward transitions for a booking's lifecycle. */
const ALLOWED_TRANSITIONS: Readonly<Record<BookingStatus, readonly BookingStatus[]>> = {
  pending: ['awaiting_driver', 'confirmed', 'rejected', 'expired', 'cancelled_by_passenger'],
  awaiting_driver: [
    'confirmed',
    'rejected',
    'expired',
    'cancelled_by_passenger',
    'cancelled_by_driver',
  ],
  confirmed: ['picked_up', 'cancelled_by_passenger', 'cancelled_by_driver', 'no_show'],
  rejected: [],
  expired: [],
  picked_up: ['completed', 'cancelled_by_driver'],
  completed: [],
  cancelled_by_passenger: [],
  cancelled_by_driver: [],
  no_show: [],
};

/** Terminal booking statuses permitting no subsequent transitions. */
export const TERMINAL_BOOKING_STATUSES: readonly BookingStatus[] = [
  'rejected',
  'expired',
  'completed',
  'cancelled_by_passenger',
  'cancelled_by_driver',
  'no_show',
];

/** Statuses representing pending booking approval prior to timeout or confirmation. */
export const PENDING_APPROVAL_STATUSES: readonly BookingStatus[] = ['pending', 'awaiting_driver'];

/** Returns true when transitioning a booking from `from` to `to` is valid. */
export function canTransitionBookingStatus(from: BookingStatus, to: BookingStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Returns true when `status` is a terminal booking state. */
export function isTerminalBookingStatus(status: BookingStatus): boolean {
  return TERMINAL_BOOKING_STATUSES.includes(status);
}
