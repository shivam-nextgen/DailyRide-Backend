import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import type {
  DriverCancellationDependencies,
  DriverCancellationService,
} from '../interfaces/bookings.interface.js';
import {
  createDriverCancellationRepository,
  DRIVER_CANCELLABLE_BOOKING_STATUSES,
} from '../repositories/booking-cancellation-settlement.repository.js';

/** Admin alert payload sets `escalateForSuspension: true` once strike count reaches this threshold. */
export const DRIVER_STRIKE_ESCALATION_THRESHOLD = 3;
/** Maximum bookings cancelled in a single ride-cancellation transaction batch. */
export const MAX_RIDE_BOOKINGS_CANCEL_BATCH = 100;

function assertReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new AppError('VALIDATION_ERROR', 'Cancellation reason must be 3 to 500 characters');
  }
  return reason;
}

/**
 * Creates the driver cancellation service handling individual booking cancellations and full-ride
 * cancellations with 100% hold release, seat restoration, strike recording, and admin escalation alerts.
 */
export function createDriverCancellationService(
  deps: DriverCancellationDependencies,
): DriverCancellationService {
  const { capacity, walletHolds } = deps;
  const repository = deps.repository ?? deps.store ?? createDriverCancellationRepository();

  return {
    async cancelBooking(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.bookingId, 'bookingId');
      const reason = assertReason(input.reason);

      return repository.runInTransaction(async (session) => {
        const existing = await repository.findBookingById(input.bookingId, session);
        if (!existing || existing.driverId.toHexString() !== input.driverId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'cancelled_by_driver') {
          const strikeCount = await repository.getDriverStrikeCount(input.driverId, session);
          return {
            booking: toBookingDto(existing),
            refundPaise: existing.refundPaise,
            strikeCount,
            escalateForSuspension:
              strikeCount !== null && strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD,
            replayed: true,
          };
        }
        if (!DRIVER_CANCELLABLE_BOOKING_STATUSES.includes(existing.status)) {
          throw new AppError(
            'BOOKING_NOT_CANCELLABLE',
            `Booking cannot be cancelled by driver from status "${existing.status}"`,
          );
        }

        const refundPaise = existing.fareSnapshot.totalPassengerPayablePaise;
        const updated = await repository.cancelIfDriverCancellable({
          bookingId: input.bookingId,
          driverId: input.driverId,
          reason,
          refundPaise,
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
        await walletHolds.releaseHold({
          bookingId: input.bookingId,
          description: '100% hold released — booking cancelled by driver',
          session,
        });

        const strikeCount = await repository.incrementDriverStrike(input.driverId, session);
        const escalateForSuspension = strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD;

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.cancelled_by_driver',
            aggregateType: 'booking',
            aggregateId: input.bookingId,
            dedupeKey: `booking.cancelled_by_driver:${input.bookingId}`,
            payload: {
              bookingId: input.bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId: input.driverId,
              passengerId: updated.passengerId.toHexString(),
              refundPaise,
              reason,
            },
          },
          session,
        );
        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'admin.driver_cancellation_alert',
            aggregateType: 'driver',
            aggregateId: input.driverId,
            dedupeKey: `admin.driver_cancellation_alert:booking:${input.bookingId}`,
            payload: {
              scope: 'booking',
              bookingId: input.bookingId,
              rideId: updated.rideId.toHexString(),
              driverId: input.driverId,
              affectedBookingsCount: 1,
              totalReleasedPaise: refundPaise,
              strikeCount,
              escalateForSuspension,
              reason,
            },
          },
          session,
        );

        return {
          booking: toBookingDto(updated),
          refundPaise,
          strikeCount,
          escalateForSuspension,
          replayed: false,
        };
      }, input.session);
    },

    async cancelRideBookings(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.rideId, 'rideId');
      const reason = assertReason(input.reason);

      return repository.runInTransaction(async (session) => {
        const active = await repository.findActiveBookingsByRide(
          input.rideId,
          input.driverId,
          MAX_RIDE_BOOKINGS_CANCEL_BATCH,
          session,
        );

        const cancelledBookingIds: string[] = [];
        const alreadyCancelledBookingIds: string[] = [];
        let totalReleasedPaise = 0;

        for (const booking of active) {
          const bookingId = booking._id.toHexString();
          const refundPaise = booking.fareSnapshot.totalPassengerPayablePaise;
          const updated = await repository.cancelIfDriverCancellable({
            bookingId,
            driverId: input.driverId,
            reason,
            refundPaise,
            session,
          });
          if (!updated) {
            alreadyCancelledBookingIds.push(bookingId);
            continue;
          }

          await capacity.releaseReservation({
            bookingId,
            allowedStatuses: ['held', 'confirmed'],
            session,
          });
          await walletHolds.releaseHold({
            bookingId,
            description: '100% hold released — ride cancelled by driver',
            session,
          });
          await repository.insertOutboxEventIdempotent(
            {
              eventType: 'booking.cancelled_by_driver',
              aggregateType: 'booking',
              aggregateId: bookingId,
              dedupeKey: `booking.cancelled_by_driver:${bookingId}`,
              payload: {
                bookingId,
                bookingCode: updated.bookingCode,
                rideId: input.rideId,
                driverId: input.driverId,
                passengerId: updated.passengerId.toHexString(),
                refundPaise,
                reason,
              },
            },
            session,
          );

          cancelledBookingIds.push(bookingId);
          totalReleasedPaise += refundPaise;
        }

        if (cancelledBookingIds.length === 0) {
          const strikeCount = await repository.getDriverStrikeCount(input.driverId, session);
          return {
            rideId: input.rideId,
            cancelledBookingIds,
            alreadyCancelledBookingIds,
            totalReleasedPaise: 0,
            strikeAdded: false,
            strikeCount,
            escalateForSuspension:
              strikeCount !== null && strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD,
          };
        }

        const strikeCount = await repository.incrementDriverStrike(input.driverId, session);
        const escalateForSuspension = strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD;

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'admin.driver_cancellation_alert',
            aggregateType: 'driver',
            aggregateId: input.driverId,
            dedupeKey: `admin.driver_cancellation_alert:ride:${input.rideId}`,
            payload: {
              scope: 'ride',
              rideId: input.rideId,
              driverId: input.driverId,
              affectedBookingsCount: cancelledBookingIds.length,
              totalReleasedPaise,
              strikeCount,
              escalateForSuspension,
              reason,
            },
          },
          session,
        );

        return {
          rideId: input.rideId,
          cancelledBookingIds,
          alreadyCancelledBookingIds,
          totalReleasedPaise,
          strikeAdded: true,
          strikeCount,
          escalateForSuspension,
        };
      }, input.session);
    },
  };
}
