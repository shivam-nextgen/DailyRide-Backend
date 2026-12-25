import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { assertObjectId, isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { buildPageMeta } from '@/utils/pagination.js';
import { assertIdempotencyKey } from '@/utils/validation.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import type {
  BookingService,
  BookingServiceDependencies,
} from '../interfaces/bookings.interface.js';
import { createBookingRepository } from '../repositories/booking.repository.js';

/** Default driver approval timeout for `approval`-mode bookings (15 minutes). */
export const APPROVAL_TIMEOUT_MINUTES = 15;

function generateBookingCode(): string {
  return `DR-${randomBytes(5).toString('hex').toUpperCase()}`;
}

/**
 * Orchestrates booking creation inside a single MongoDB transaction:
 *   1. Validate quote ownership/expiry & re-check live ride status/routeVersion/womenOnly.
 *   2. Atomically reserve overlapping segment capacity bins.
 *   3. Atomically place passenger wallet hold + append ledger entry.
 *   4. Confirm reservation immediately for `instant` rides or set expiry for `awaiting_driver`.
 *   5. Persist authoritative `bookings` document referencing hold + reservation IDs.
 *
 * If ANY step throws, MongoDB aborts the transaction and rolls back all prior steps.
 */
export function createBookingService(deps: BookingServiceDependencies): BookingService {
  const { quotes, capacity, walletHolds, canIncludeWomenOnly } = deps;
  const repository = deps.repository ?? deps.store ?? createBookingRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async createBooking(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.quoteId, 'quoteId');
      const idempotencyKey = assertIdempotencyKey(input.idempotencyKey, 8);
      const now = clock.now();

      try {
        return await repository.runInTransaction(async (session) => {
          const existing = await repository.findByIdempotencyKey(idempotencyKey, session);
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
            return { booking: toBookingDto(existing), replayed: true };
          }

          const quote = await quotes.getOwnedQuote(input.passengerId, input.quoteId);
          const rideId = quote.rideId.toHexString();
          const ride = await repository.findRideById(rideId, session);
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
          const created = await repository.createBooking(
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

          return { booking: toBookingDto(created), replayed: false };
        }, input.session);
      } catch (error) {
        if (!input.session && isDuplicateKeyError(error)) {
          const raced = await repository.findByIdempotencyKey(idempotencyKey);
          if (
            raced &&
            raced.passengerId.toHexString() === input.passengerId &&
            raced.quoteId.toHexString() === input.quoteId
          ) {
            return { booking: toBookingDto(raced), replayed: true };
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
      const doc = await repository.findOwnedById(passengerId, bookingId);
      if (!doc) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      return toBookingDto(doc);
    },

    async listMine(passengerId, { status, page }) {
      assertObjectId(passengerId, 'passengerId');
      const { docs, total } = await repository.listByPassenger({ passengerId, status, page });
      return {
        items: docs.map(toBookingDto),
        meta: buildPageMeta(page, total),
      };
    },
  };
}
