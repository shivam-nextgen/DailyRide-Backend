import type { RequestHandler } from 'express';
import type { ClientSession } from 'mongoose';
import type { CapacityService } from '@/modules/capacity/index.js';
import type { RideDocument } from '@/modules/rides/index.js';
import type { TrackingAuthService } from '@/modules/tracking/index.js';
import type { WalletHoldService, WalletService } from '@/modules/wallet/index.js';
import type { Clock } from '@/utils/date.js';
import type { BookingDocument } from '../models/booking.model.js';
import type {
  BookingApprovalService,
  BookingCompletionService,
  BookingDto,
  BookingOutboxEventInput,
  BookingService,
  PickupVerificationService,
} from './booking-lifecycle.interface.js';
import type { BookingQuoteService } from './booking-quote.interface.js';

/** Tier classification for passenger cancellation fees. */
export type CancellationTier = 'pending_free' | 'early_free' | 'mid_window' | 'late_window';

/** Configurable time cutoffs and fee basis points for passenger cancellations. */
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

/** Exact integer-paise fee and refund breakdown for a passenger cancellation. */
export interface PassengerCancellationDecision {
  tier: CancellationTier;
  minutesBeforeDeparture: number;
  feeBasisPoints: number;
  cancellationFeePaise: number;
  refundPaise: number;
}

/** Result returned by `PassengerCancellationService.cancel`. */
export interface PassengerCancelResult {
  booking: BookingDto;
  tier: CancellationTier | null;
  cancellationFeePaise: number;
  refundPaise: number;
  replayed: boolean;
}

/** Persistence contract for passenger-initiated booking cancellations. */
export interface PassengerCancellationRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findBookingById(bookingId: string, session: ClientSession): Promise<BookingDocument | null>;
  findRideById(rideId: string, session: ClientSession): Promise<RideDocument | null>;
  cancelIfCancellable(input: {
    bookingId: string;
    passengerId: string;
    reason?: string | undefined;
    cancellationFeePaise: number;
    refundPaise: number;
    paymentStatus: 'not_due' | 'partially_refunded';
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type PassengerCancellationStore = PassengerCancellationRepository;

/** Dependencies accepted by `createPassengerCancellationService`. */
export interface PassengerCancellationDependencies {
  capacity: Pick<CapacityService, 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold' | 'settleHold'>;
  policy?: PassengerCancellationPolicy;
  repository?: PassengerCancellationRepository;
  store?: PassengerCancellationRepository;
  clock?: Clock;
}

/** Service executing transactional passenger cancellations with tiered hold release/settlement. */
export interface PassengerCancellationService {
  cancel(input: {
    passengerId: string;
    bookingId: string;
    reason?: string | undefined;
    session?: ClientSession | undefined;
  }): Promise<PassengerCancelResult>;
}

/** Result returned by `DriverCancellationService.cancelBooking`. */
export interface DriverCancelBookingResult {
  booking: BookingDto;
  refundPaise: number;
  strikeCount: number | null;
  escalateForSuspension: boolean;
  replayed: boolean;
}

/** Result returned by `DriverCancellationService.cancelRideBookings`. */
export interface DriverCancelRideBookingsResult {
  rideId: string;
  cancelledBookingIds: string[];
  alreadyCancelledBookingIds: string[];
  totalReleasedPaise: number;
  strikeAdded: boolean;
  strikeCount: number | null;
  escalateForSuspension: boolean;
}

/** Persistence contract for driver booking/ride cancellations and strike accounting. */
export interface DriverCancellationRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findBookingById(bookingId: string, session: ClientSession): Promise<BookingDocument | null>;
  findActiveBookingsByRide(
    rideId: string,
    driverId: string,
    limit: number,
    session: ClientSession,
  ): Promise<BookingDocument[]>;
  cancelIfDriverCancellable(input: {
    bookingId: string;
    driverId: string;
    reason: string;
    refundPaise: number;
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  incrementDriverStrike(driverId: string, session: ClientSession): Promise<number>;
  getDriverStrikeCount(driverId: string, session: ClientSession): Promise<number | null>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type DriverCancellationStore = DriverCancellationRepository;

/** Dependencies accepted by `createDriverCancellationService`. */
export interface DriverCancellationDependencies {
  capacity: Pick<CapacityService, 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold'>;
  repository?: DriverCancellationRepository;
  store?: DriverCancellationRepository;
}

/** Service executing transactional driver cancellations, full passenger refunds, and strike recording. */
export interface DriverCancellationService {
  cancelBooking(input: {
    driverId: string;
    bookingId: string;
    reason: string;
    session?: ClientSession | undefined;
  }): Promise<DriverCancelBookingResult>;
  /**
   * Cancels all active bookings on a driver-cancelled ride inside one transaction, releasing
   * 100% of passenger holds and segment seats, adding one strike for the ride cancellation
   * (only if bookings were affected), and emitting one consolidated Admin alert.
   */
  cancelRideBookings(input: {
    driverId: string;
    rideId: string;
    reason: string;
    session?: ClientSession | undefined;
  }): Promise<DriverCancelRideBookingsResult>;
}

/** Settlement status discriminator returned by `SettlementService.settleCompletedBooking`. */
export type SettlementOutcome = 'settled' | 'already_settled' | 'exception';

/** Result returned by `SettlementService.settleCompletedBooking`. */
export interface SettleCompletedBookingResult {
  bookingId: string;
  outcome: SettlementOutcome;
  finalFarePaise: number;
  heldFarePaise: number;
  settledPaise: number;
  releasedRemainderPaise: number;
  commissionPaise: number;
  taxPaise: number;
  driverEarningPaise: number;
  aboveHoldPaise: number;
  replayed: boolean;
}

/** Persistence contract for transactional post-ride wallet settlement. */
export interface SettlementRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findBookingById(bookingId: string, session: ClientSession): Promise<BookingDocument | null>;
  markBookingPaidIfHeld(bookingId: string, session: ClientSession): Promise<BookingDocument | null>;
  markBookingExceptionIfHeld(
    bookingId: string,
    aboveHoldPaise: number,
    session: ClientSession,
  ): Promise<BookingDocument | null>;
  incrementDriverRideStats(
    driverId: string,
    earningPaise: number,
    session: ClientSession,
  ): Promise<void>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type SettlementStore = SettlementRepository;

/** Dependencies accepted by `createSettlementService`. */
export interface SettlementServiceDependencies {
  wallet: Pick<WalletService, 'recordLedgerEntry'>;
  walletHolds: Pick<WalletHoldService, 'getHoldByBookingId' | 'settleHold' | 'markException'>;
  repository?: SettlementRepository;
  store?: SettlementRepository;
}

/** Service settling completed bookings against held funds and crediting driver net earnings. */
export interface SettlementService {
  settleCompletedBooking(input: {
    bookingId: string;
    session?: ClientSession | undefined;
  }): Promise<SettleCompletedBookingResult>;
}

/** Dependencies accepted by `createBookingsRouter` and `createBookingsController`. */
export interface BookingsRouterDependencies {
  quotes: BookingQuoteService;
  bookings: BookingService;
  approvals: BookingApprovalService;
  passengerCancellations: PassengerCancellationService;
  driverCancellations: DriverCancellationService;
  pickupVerification: PickupVerificationService;
  completion: BookingCompletionService;
  trackingAuth: Pick<TrackingAuthService, 'getBookingTracking'>;
  authenticate: RequestHandler;
}
