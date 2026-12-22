import { randomBytes } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { BookingPaymentStatus, BookingStatus, Currency } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import {
  buildPageMeta,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '../../utils/pagination.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import { RideModel, type RideDocument } from '../rides/ride.model.js';
import type { WalletHoldService } from '../wallet/wallet-hold.service.js';
import type { BookingQuoteService } from './booking-quote.service.js';
import { BookingModel, type Booking, type BookingDocument } from './booking.model.js';

const DUPLICATE_KEY = 11000;
/** Default driver approval timeout for `approval`-mode bookings (15 minutes). */
export const APPROVAL_TIMEOUT_MINUTES = 15;

export interface BookingView {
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

export interface CreateBookingInput {
  passengerId: string;
  quoteId: string;
  idempotencyKey: string;
  session?: ClientSession | undefined;
}

export interface CreateBookingResult {
  booking: BookingView;
  replayed: boolean;
}

export interface BookingStore {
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

function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return (error as { code?: unknown }).code === DUPLICATE_KEY;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

function assertIdempotencyKey(raw: string): string {
  const key = raw.trim();
  if (key.length < 8 || key.length > 128) {
    throw new AppError('VALIDATION_ERROR', 'idempotencyKey must be between 8 and 128 characters');
  }
  return key;
}

function generateBookingCode(): string {
  return `DR-${randomBytes(5).toString('hex').toUpperCase()}`;
}

function toView(doc: BookingDocument): BookingView {
  // Never expose `rideOtpHash` or internal keys.
  return {
    id: doc._id.toHexString(),
    bookingCode: doc.bookingCode,
    rideId: doc.rideId.toHexString(),
    driverId: doc.driverId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    quoteId: doc.quoteId.toHexString(),
    routeVersion: doc.routeVersion,
    seats: doc.seats,
    pickup: {
      address: doc.pickup.address,
      location: [...doc.pickup.location.coordinates],
      snappedLocation: [...doc.pickup.snappedLocation.coordinates],
      routeFraction: doc.pickup.routeFraction,
      offsetMeters: doc.pickup.offsetMeters,
    },
    drop: {
      address: doc.drop.address,
      location: [...doc.drop.location.coordinates],
      snappedLocation: [...doc.drop.snappedLocation.coordinates],
      routeFraction: doc.drop.routeFraction,
      offsetMeters: doc.drop.offsetMeters,
    },
    segmentDistanceMeters: doc.segmentDistanceMeters,
    segmentIndexes: [...doc.segmentIndexes],
    fareSnapshot: {
      ...doc.fareSnapshot,
      calculatedAt: doc.fareSnapshot.calculatedAt.toISOString(),
    },
    walletHoldId: doc.walletHoldId.toHexString(),
    capacityReservationId: doc.capacityReservationId.toHexString(),
    paymentStatus: doc.paymentStatus,
    status: doc.status,
    cancellationFeePaise: doc.cancellationFeePaise,
    refundPaise: doc.refundPaise,
    expiresAt: doc.expiresAt ? doc.expiresAt.toISOString() : null,
    completedAt: doc.completedAt ? doc.completedAt.toISOString() : null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

const defaultStore: BookingStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async findByIdempotencyKey(idempotencyKey, session) {
    return BookingModel.findOne({ idempotencyKey })
      .session(session ?? null)
      .lean<BookingDocument>()
      .exec();
  },

  async findRideById(rideId, session) {
    return RideModel.findById(rideId).session(session).lean<RideDocument>().exec();
  },

  async createBooking(doc, session) {
    const [created] = await BookingModel.create([doc], { session });
    if (!created) throw new AppError('INTERNAL_ERROR', 'Failed to persist booking');
    return created.toObject() as unknown as BookingDocument;
  },

  async findOwnedById(passengerId, bookingId) {
    return BookingModel.findOne({
      _id: new Types.ObjectId(bookingId),
      passengerId: new Types.ObjectId(passengerId),
    })
      .lean<BookingDocument>()
      .exec();
  },

  async listByPassenger({ passengerId, status, page }) {
    const filter: Record<string, unknown> = { passengerId: new Types.ObjectId(passengerId) };
    if (status) filter['status'] = status;
    const { skip, limit } = toSkipLimit(page);
    const [docs, total] = await Promise.all([
      BookingModel.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean<BookingDocument[]>()
        .exec(),
      BookingModel.countDocuments(filter).exec(),
    ]);
    return { docs, total };
  },
};

export interface BookingServiceDependencies {
  quotes: Pick<BookingQuoteService, 'getOwnedQuote'>;
  capacity: Pick<CapacityService, 'reserveSegments' | 'confirmReservation'>;
  walletHolds: Pick<WalletHoldService, 'placeHold'>;
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  store?: BookingStore;
  clock?: Clock;
}

export interface BookingService {
  createBooking(input: CreateBookingInput): Promise<CreateBookingResult>;
  getMine(passengerId: string, bookingId: string): Promise<BookingView>;
  listMine(
    passengerId: string,
    input: { status?: BookingStatus | undefined; page: PageQuery },
  ): Promise<{ items: BookingView[]; meta: PageMeta }>;
}

/**
 * Orchestrates booking creation inside a single MongoDB transaction:
 *   1. Validate quote ownership/expiry & re-check live ride status/routeVersion/womenOnly.
 *   2. Atomically reserve overlapping segment capacity bins (E05).
 *   3. Atomically place passenger wallet hold + append ledger entry (F01 + F02).
 *   4. Confirm reservation immediately for `instant` rides or set expiry for `awaiting_driver`.
 *   5. Persist authoritative `bookings` document referencing hold + reservation IDs.
 *
 * If ANY step throws, MongoDB aborts the transaction and rolls back ALL prior steps —
 * zero orphaned seats, zero orphaned holds, zero phantom bookings.
 */
export function createBookingService(deps: BookingServiceDependencies): BookingService {
  const { quotes, capacity, walletHolds, canIncludeWomenOnly } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async createBooking(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.quoteId, 'quoteId');
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey);
      const now = clock.now();

      try {
        return await store.runInTransaction(async (session) => {
          const existing = await store.findByIdempotencyKey(idempotencyKey, session);
          if (existing) {
            if (
              existing.passengerId.toHexString() !== input.passengerId ||
              existing.quoteId.toHexString() !== input.quoteId
            ) {
              throw new AppError(
                'CONFLICT',
                'Idempotency key already used with different booking parameters',
              );
            }
            return { booking: toView(existing), replayed: true };
          }

          const quote = await quotes.getOwnedQuote(input.passengerId, input.quoteId);
          const rideId = quote.rideId.toHexString();
          const ride = await store.findRideById(rideId, session);
          if (!ride) {
            throw new AppError('RIDE_NOT_FOUND', 'Ride not found');
          }
          if (ride.status !== 'scheduled' || ride.departureAt.getTime() <= now.getTime()) {
            throw new AppError('RIDE_NOT_BOOKABLE', 'This ride is no longer open for booking');
          }
          if (ride.route.routeVersion !== quote.routeVersion) {
            throw new AppError(
              'CONFLICT',
              'Ride route changed after your quote was issued; request a fresh quote',
            );
          }
          if (ride.driverId.toHexString() === input.passengerId) {
            throw new AppError('RIDE_NOT_BOOKABLE', 'Drivers cannot book their own ride');
          }
          if (ride.womenOnly) {
            const allowed = canIncludeWomenOnly
              ? await canIncludeWomenOnly(input.passengerId)
              : false;
            if (!allowed) {
              throw new AppError('FORBIDDEN', 'This ride is reserved for women passengers');
            }
          }

          const bookingObjectId = new Types.ObjectId();
          const bookingId = bookingObjectId.toHexString();
          const isInstant = ride.bookingMode === 'instant';
          const approvalExpiresAt = isInstant
            ? undefined
            : new Date(
                Math.min(
                  now.getTime() + APPROVAL_TIMEOUT_MINUTES * 60_000,
                  ride.departureAt.getTime(),
                ),
              );

          // Step A: Atomic segment reservation (throws SEGMENT_CAPACITY_UNAVAILABLE on shortfall).
          const reserved = await capacity.reserveSegments({
            rideId,
            bookingId,
            passengerId: input.passengerId,
            seats: quote.seats,
            pickupFraction: quote.pickup.routeFraction,
            dropFraction: quote.drop.routeFraction,
            session,
          });

          // Step B: Atomic wallet hold + ledger entry (aborts & rolls back Step A on shortfall).
          const holdResult = await walletHolds.placeHold({
            passengerId: input.passengerId,
            bookingId,
            estimatedFarePaise: quote.estimatedFarePaise,
            expiresAt: approvalExpiresAt,
            idempotencyKey: `hold:${bookingId}`,
            session,
          });

          // Step C: Instant bookings confirm capacity reservation inside the same transaction.
          if (isInstant) {
            await capacity.confirmReservation({ bookingId, session });
          }

          // Step D: Persist booking document linking hold + reservation + immutable fare snapshot.
          const created = await store.createBooking(
            {
              _id: bookingObjectId,
              bookingCode: generateBookingCode(),
              rideId: ride._id,
              driverId: ride.driverId,
              passengerId: new Types.ObjectId(input.passengerId),
              quoteId: quote._id,
              routeVersion: ride.route.routeVersion,
              seats: quote.seats,
              pickup: quote.pickup,
              drop: quote.drop,
              segmentDistanceMeters: quote.segmentDistanceMeters,
              segmentIndexes: reserved.segmentIndexes,
              fareSnapshot: quote.fareSnapshot,
              walletHoldId: new Types.ObjectId(holdResult.hold.id),
              capacityReservationId: new Types.ObjectId(reserved.reservation.id),
              paymentStatus: 'held',
              status: isInstant ? 'confirmed' : 'awaiting_driver',
              idempotencyKey,
              rideOtpAttempts: 0,
              cancellationFeePaise: 0,
              refundPaise: 0,
              ...(approvalExpiresAt ? { expiresAt: approvalExpiresAt } : {}),
            },
            session,
          );

          return { booking: toView(created), replayed: false };
        }, input.session);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const raced = await store.findByIdempotencyKey(idempotencyKey);
          if (
            raced &&
            raced.passengerId.toHexString() === input.passengerId &&
            raced.quoteId.toHexString() === input.quoteId
          ) {
            return { booking: toView(raced), replayed: true };
          }
          throw new AppError('CONFLICT', 'Booking conflict for this idempotency key', {
            cause: error,
          });
        }
        throw error;
      }
    },

    async getMine(passengerId, bookingId) {
      assertObjectId(passengerId, 'passengerId');
      assertObjectId(bookingId, 'bookingId');
      const doc = await store.findOwnedById(passengerId, bookingId);
      if (!doc) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      return toView(doc);
    },

    async listMine(passengerId, { status, page }) {
      assertObjectId(passengerId, 'passengerId');
      const { docs, total } = await store.listByPassenger({ passengerId, status, page });
      return {
        items: docs.map(toView),
        meta: buildPageMeta(page, total),
      };
    },
  };
}
