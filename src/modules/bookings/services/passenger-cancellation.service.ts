import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import {
  calculatePassengerCancellation,
  DEFAULT_PASSENGER_CANCELLATION_POLICY,
} from '../helpers/cancellation-policy.helper.js';
import type {
  PassengerCancellationDependencies,
  PassengerCancellationService,
} from '../interfaces/bookings.interface.js';
import {
  createPassengerCancellationRepository,
  PASSENGER_CANCELLABLE_STATUSES,
} from '../repositories/booking-cancellation-settlement.repository.js';

/**
 * Creates the passenger-initiated cancellation service enforcing tiered time-window fee math,
 * transactional seat/hold release, and outbox notifications.
 */
export function createPassengerCancellationService(
  deps: PassengerCancellationDependencies,
): PassengerCancellationService {
  const { capacity, walletHolds } = deps;
  const policy = deps.policy ?? DEFAULT_PASSENGER_CANCELLATION_POLICY;
  const repository = deps.repository ?? deps.store ?? createPassengerCancellationRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async cancel(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();
      const trimmedReason = input.reason?.trim();

      return repository.runInTransaction(async (session) => {
        const existing = await repository.findBookingById(input.bookingId, session);
        if (!existing || existing.passengerId.toHexString() !== input.passengerId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'cancelled_by_passenger') {
          return {
            booking: toBookingDto(existing),
            tier: null,
            cancellationFeePaise: existing.cancellationFeePaise,
            refundPaise: existing.refundPaise,
            replayed: true,
          };
        }
        if (!PASSENGER_CANCELLABLE_STATUSES.includes(existing.status)) {
          throw new AppError(
            'BOOKING_NOT_CANCELLABLE',
            `Booking cannot be cancelled from status "${existing.status}"`,
          );
        }

        const ride = await repository.findRideById(existing.rideId.toHexString(), session);
        if (!ride) {
          throw new AppError('RIDE_NOT_FOUND', 'Associated ride not found');
        }

        const decision = calculatePassengerCancellation({
          status: existing.status,
          departureAt: ride.departureAt,
          now,
          heldFarePaise: existing.fareSnapshot.totalPassengerPayablePaise,
          policy,
        });

        const updated = await repository.cancelIfCancellable({
          bookingId: input.bookingId,
          passengerId: input.passengerId,
          reason: trimmedReason,
          cancellationFeePaise: decision.cancellationFeePaise,
          refundPaise: decision.refundPaise,
          paymentStatus: decision.cancellationFeePaise > 0 ? 'partially_refunded' : 'not_due',
          session,
        });
        if (!updated) {
          throw new AppError('CONFLICT', 'Booking status changed concurrently; please retry');
        }

        await capacity.releaseReservation({
          bookingId: input.bookingId,
          allowedStatuses: ['held', 'confirmed'],
          session,
        });

        if (decision.cancellationFeePaise > 0) {
          await walletHolds.settleHold({
            bookingId: input.bookingId,
            settleAmountPaise: decision.cancellationFeePaise,
            releaseRemainder: true,
            idempotencyKey: `cancel_fee:${input.bookingId}`,
            description: `Passenger cancellation fee (${decision.tier})`,
            session,
          });
        } else {
          await walletHolds.releaseHold({
            bookingId: input.bookingId,
            description: 'Passenger free cancellation hold release',
            session,
          });
        }

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.cancelled_by_passenger',
            aggregateType: 'booking',
            aggregateId: input.bookingId,
            dedupeKey: `booking.cancelled_by_passenger:${input.bookingId}`,
            payload: {
              bookingId: input.bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId: updated.driverId.toHexString(),
              passengerId: input.passengerId,
              tier: decision.tier,
              cancellationFeePaise: decision.cancellationFeePaise,
              refundPaise: decision.refundPaise,
            },
          },
          session,
        );

        return {
          booking: toBookingDto(updated),
          tier: decision.tier,
          cancellationFeePaise: decision.cancellationFeePaise,
          refundPaise: decision.refundPaise,
          replayed: false,
        };
      }, input.session);
    },
  };
}
