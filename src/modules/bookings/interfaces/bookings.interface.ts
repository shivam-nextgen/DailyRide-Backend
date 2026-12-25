import type { RequestHandler } from 'express';
import type { ClientSession, Types } from 'mongoose';
import type { CapacityService } from '@/modules/capacity/index.js';
import type { RideDocument } from '@/modules/rides/index.js';
import type { TrackingAuthService } from '@/modules/tracking/tracking-auth.service.js';
import type { WalletHoldService, WalletService } from '@/modules/wallet/index.js';
import type { BookingPaymentStatus, BookingStatus, Currency, WalletStatus } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type { LngLat } from '@/utils/route-geometry.js';
import type { BookingQuote, BookingQuoteDocument } from '../models/booking-quote.model.js';
import type { FareSnapshot } from '../models/booking-subschemas.js';
import type { Booking, BookingDocument } from '../models/booking.model.js';

/** Wallet precondition reason code returned during quote evaluation. */
export type WalletPreconditionReason =
  'ok' | 'insufficient_balance' | 'wallet_frozen' | 'wallet_closed';

/** Precondition check result pairing passenger wallet status and estimated booking fare. */
export interface WalletPrecondition {
  walletStatus: WalletStatus | 'missing';
  availableBalancePaise: number;
  estimatedFarePaise: number;
  shortfallPaise: number;
  canBook: boolean;
  reason: WalletPreconditionReason;
}

/** Public booking quote DTO returned before booking creation. */
export interface BookingQuoteDto {
  id: string;
  passengerId: string;
  rideId: string;
  driverId: string;
  routeVersion: number;
  seats: number;
  pickup: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  drop: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  segmentDistanceMeters: number;
  segmentIndexes: number[];
  availableSeatsOnSegment: number;
  fareSnapshot: {
    fullRoutePricePerSeatPaise: number;
    segmentFraction: number;
    rawFarePaise: number;
    minimumFarePaise: number;
    minimumFareApplied: boolean;
    farePaise: number;
    commissionBasisPoints: number;
    commissionPercent: number;
    commissionPaise: number;
    taxPaise: number;
    driverEarningPaise: number;
    totalPassengerPayablePaise: number;
    currency: Currency;
    cityConfigVersion: number;
    pricingVersion: number;
    calculatedAt: string;
  };
  walletRequirement: WalletPrecondition;
  expiresAt: string;
  createdAt: string;
}

/** Backwards-compatible alias for `BookingQuoteDto`. */
export type BookingQuoteView = BookingQuoteDto;

/** Input payload for creating a passenger booking quote. */
export interface CreateBookingQuoteInput {
  passengerId: string;
  rideId: string;
  pickup: { address: string; location: LngLat };
  drop: { address: string; location: LngLat };
  seats: number;
}

/** Persistence contract for booking fare quotes and ride lookups. */
export interface BookingQuoteRepository {
  findRideById(rideId: string): Promise<RideDocument | null>;
  createQuote(doc: BookingQuote): Promise<BookingQuoteDocument>;
  findOwnedQuoteById(passengerId: string, quoteId: string): Promise<BookingQuoteDocument | null>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type BookingQuoteStore = BookingQuoteRepository;

/** Dependencies accepted by `createBookingQuoteService`. */
export interface BookingQuoteServiceDependencies {
  capacity: Pick<CapacityService, 'getSegments'>;
  wallet: Pick<WalletService, 'getWallet'>;
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  repository?: BookingQuoteRepository;
  store?: BookingQuoteRepository;
  clock?: Clock;
}

/** Ephemeral booking quote generation and retrieval service. */
export interface BookingQuoteService {
  createQuote(input: CreateBookingQuoteInput): Promise<BookingQuoteDto>;
  getOwnedQuote(passengerId: string, quoteId: string): Promise<BookingQuoteDocument>;
}

/** Public booking DTO returned by passenger and driver booking endpoints. */
export interface BookingDto {
  id: string;
  bookingCode: string;
  rideId: string;
  driverId: string;
  passengerId: string;
  quoteId: string;
  routeVersion: number;
  seats: number;
  pickup: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  drop: {
    address: string;
    location: [number, number];
    snappedLocation: [number, number];
    routeFraction: number;
    offsetMeters: number;
  };
  segmentDistanceMeters: number;
  segmentIndexes: number[];
  fareSnapshot: {
    fullRoutePricePerSeatPaise: number;
    segmentFraction: number;
    rawFarePaise: number;
    minimumFarePaise: number;
    minimumFareApplied: boolean;
    farePaise: number;
    commissionBasisPoints: number;
    commissionPercent: number;
    commissionPaise: number;
    taxPaise: number;
    driverEarningPaise: number;
    totalPassengerPayablePaise: number;
    currency: Currency;
    cityConfigVersion: number;
    pricingVersion: number;
    calculatedAt: string;
  };
  walletHoldId: string;
  capacityReservationId: string;
  paymentStatus: BookingPaymentStatus;
  status: BookingStatus;
  cancellationFeePaise: number;
  refundPaise: number;
  expiresAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Backwards-compatible alias for `BookingDto`. */
export type BookingView = BookingDto;

/** Input payload for transactional booking creation. */
export interface CreateBookingInput {
  passengerId: string;
  quoteId: string;
  idempotencyKey: string;
  session?: ClientSession | undefined;
}

/** Result returned by `BookingService.createBooking`. */
export interface CreateBookingResult {
  booking: BookingDto;
  replayed: boolean;
}

/** Persistence contract for booking creation and passenger queries. */
export interface BookingRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findByIdempotencyKey(
    idempotencyKey: string,
    session?: ClientSession,
  ): Promise<BookingDocument | null>;
  findRideById(rideId: string, session: ClientSession): Promise<RideDocument | null>;
  createBooking(
    doc: Booking & { _id: Types.ObjectId },
    session: ClientSession,
  ): Promise<BookingDocument>;
  findOwnedById(passengerId: string, bookingId: string): Promise<BookingDocument | null>;
  listByPassenger(input: {
    passengerId: string;
    status?: BookingStatus | undefined;
    page: PageQuery;
  }): Promise<{ docs: BookingDocument[]; total: number }>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type BookingStore = BookingRepository;

/** Dependencies accepted by `createBookingService`. */
export interface BookingServiceDependencies {
  quotes: Pick<BookingQuoteService, 'getOwnedQuote'>;
  capacity: Pick<CapacityService, 'reserveSegments' | 'confirmReservation'>;
  walletHolds: Pick<WalletHoldService, 'placeHold'>;
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  repository?: BookingRepository;
  store?: BookingRepository;
  clock?: Clock;
}

/** Authoritative passenger booking creation and lookup service. */
export interface BookingService {
  createBooking(input: CreateBookingInput): Promise<CreateBookingResult>;
  getMine(passengerId: string, bookingId: string): Promise<BookingDto>;
  listMine(
    passengerId: string,
    input: { status?: BookingStatus | undefined; page: PageQuery },
  ): Promise<{ items: BookingDto[]; meta: PageMeta }>;
}

/** Outbox event input contract shared across booking transactional repositories. */
export interface BookingOutboxEventInput {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
}

/** Idempotent booking mutation result (accept/reject/etc.). */
export interface BookingActionResult {
  booking: BookingDto;
  replayed: boolean;
}

/** Summary of batch expiration of timed-out pending bookings. */
export interface ExpireBookingsResult {
  expiredBookingIds: string[];
  skippedBookingIds: string[];
  failed: { bookingId: string; reason: string }[];
}

/** Persistence contract for driver booking approval/rejection and expiry jobs. */
export interface BookingApprovalRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  listPendingForDriver(input: {
    driverId: string;
    now: Date;
    page: PageQuery;
  }): Promise<{ docs: BookingDocument[]; total: number }>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  findExpiredPending(now: Date, limit: number): Promise<BookingDocument[]>;
  transitionIfStatus(input: {
    bookingId: string;
    driverId?: string | undefined;
    fromStatuses: readonly BookingStatus[];
    toStatus: BookingStatus;
    requireNotExpiredAt?: Date | undefined;
    requireExpiredAt?: Date | undefined;
    set?: Record<string, unknown> | undefined;
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type BookingApprovalStore = BookingApprovalRepository;

/** Dependencies accepted by `createBookingApprovalService`. */
export interface BookingApprovalServiceDependencies {
  capacity: Pick<CapacityService, 'confirmReservation' | 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold'>;
  repository?: BookingApprovalRepository;
  store?: BookingApprovalRepository;
  clock?: Clock;
}

/** Driver booking approval, rejection, and expiry timeout service. */
export interface BookingApprovalService {
  listDriverRequests(
    driverId: string,
    page: PageQuery,
  ): Promise<{ items: BookingDto[]; meta: PageMeta }>;
  acceptBooking(
    driverId: string,
    bookingId: string,
    session?: ClientSession,
  ): Promise<BookingActionResult>;
  rejectBooking(
    driverId: string,
    bookingId: string,
    reason?: string,
    session?: ClientSession,
  ): Promise<BookingActionResult>;
  expirePendingBookings(options?: { maxBatchSize?: number }): Promise<ExpireBookingsResult>;
}

/** Result of issuing a passenger pickup OTP. */
export interface IssuePickupOtpResult {
  bookingId: string;
  otp: string;
  digits: number;
  maxAttempts: number;
  issuedAt: string;
}

/** Result of verifying a passenger pickup OTP at boarding. */
export interface VerifyPickupOtpResult {
  booking: BookingDto;
  replayed: boolean;
}

/** Persistence contract for booking-bound pickup OTP state transitions. */
export interface PickupVerificationRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  saveOtpHash(input: {
    bookingId: string;
    passengerId: string;
    otpHash: string;
    issuedAt: Date;
    session?: ClientSession | undefined;
  }): Promise<BookingDocument | null>;
  recordFailedAttempt(input: {
    bookingId: string;
    driverId: string;
    maxAttempts: number;
  }): Promise<number | null>;
  markPickedUpIfOtpMatches(input: {
    bookingId: string;
    driverId: string;
    expectedOtpHash: string;
    maxAttempts: number;
    pickedAt: Date;
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type PickupVerificationStore = PickupVerificationRepository;

/** Dependencies accepted by `createPickupVerificationService`. */
export interface PickupVerificationDependencies {
  otpHashSecret: string;
  repository?: PickupVerificationRepository;
  store?: PickupVerificationRepository;
  clock?: Clock;
  generateOtp?: () => string;
}

/** Booking pickup OTP issuance and single-use verification service. */
export interface PickupVerificationService {
  issueOtp(input: { passengerId: string; bookingId: string }): Promise<IssuePickupOtpResult>;
  verifyOtp(input: {
    driverId: string;
    bookingId: string;
    otp: string;
  }): Promise<VerifyPickupOtpResult>;
}

/** Input payload for recording passenger drop and booking completion. */
export interface CompleteBookingInput {
  driverId: string;
  bookingId: string;
  /** Optional measured actual segment distance; defaults to booked `segmentDistanceMeters`. */
  actualDistanceMeters?: number | undefined;
  session?: ClientSession | undefined;
}

/** Result returned by `BookingCompletionService.completeDrop`. */
export interface CompleteBookingResult {
  booking: BookingDto;
  finalFarePaise: number;
  heldFarePaise: number;
  unusedHoldPaise: number;
  aboveHoldPaise: number;
  requiresSettlementException: boolean;
  replayed: boolean;
}

/** Persistence contract for completing a `picked_up` booking. */
export interface BookingCompletionRepository {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  markCompletedIfPickedUp(input: {
    bookingId: string;
    driverId: string;
    actualDistanceMeters: number;
    finalFareSnapshot: FareSnapshot;
    aboveHoldPaise: number;
    completedAt: Date;
    session: ClientSession;
  }): Promise<BookingDocument | null>;
  insertOutboxEventIdempotent(
    input: BookingOutboxEventInput,
    session: ClientSession,
  ): Promise<void>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type BookingCompletionStore = BookingCompletionRepository;

/** Dependencies accepted by `createBookingCompletionService`. */
export interface BookingCompletionDependencies {
  repository?: BookingCompletionRepository;
  store?: BookingCompletionRepository;
  clock?: Clock;
}

/** Service completing picked-up bookings and computing frozen final fare snapshots. */
export interface BookingCompletionService {
  completeDrop(input: CompleteBookingInput): Promise<CompleteBookingResult>;
}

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
