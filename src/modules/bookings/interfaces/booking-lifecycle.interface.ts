import type { ClientSession, Types } from 'mongoose';
import type { CapacityService } from '@/modules/capacity/index.js';
import type { RideDocument } from '@/modules/rides/index.js';
import type { WalletHoldService } from '@/modules/wallet/index.js';
import type { BookingPaymentStatus, BookingStatus, Currency } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type { FareSnapshot } from '../models/booking-subschemas.js';
import type { Booking, BookingDocument } from '../models/booking.model.js';
import type { BookingQuoteService } from './booking-quote.interface.js';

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
