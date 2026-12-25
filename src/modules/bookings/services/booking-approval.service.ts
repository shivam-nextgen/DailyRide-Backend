import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { buildPageMeta } from '@/utils/pagination.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import { PENDING_APPROVAL_STATUSES } from '../helpers/booking-status.helper.js';
import type {
  BookingApprovalService,
  BookingApprovalServiceDependencies,
} from '../interfaces/bookings.interface.js';
import { createBookingApprovalRepository } from '../repositories/booking-lifecycle.repository.js';

export const DEFAULT_BOOKING_EXPIRY_BATCH = 100;
export const MAX_BOOKING_EXPIRY_BATCH = 500;

/**
 * Handles driver approval (`accept`), rejection (`reject`), and timeout expiry (`expirePendingBookings`)
 * with conditional atomic state transitions and transactional outbox notification events.
 * Every race between driver approval and expiry job is resolved safely inside MongoDB.
 */
export function createBookingApprovalService(
  deps: BookingApprovalServiceDependencies,
): BookingApprovalService {
  const { capacity, walletHolds } = deps;
  const repository = deps.repository ?? deps.store ?? createBookingApprovalRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async listDriverRequests(driverId, page) {
      assertObjectId(driverId, 'driverId');
      const { docs, total } = await repository.listPendingForDriver({
        driverId,
        now: clock.now(),
        page,
      });
      return {
        items: docs.map(toBookingDto),
        meta: buildPageMeta(page, total),
      };
    },

    async acceptBooking(driverId, bookingId, outerSession) {
      assertObjectId(driverId, 'driverId');
      assertObjectId(bookingId, 'bookingId');
      const now = clock.now();

      return repository.runInTransaction(async (session) => {
        const updated = await repository.transitionIfStatus({
          bookingId,
          driverId,
          fromStatuses: ['awaiting_driver'],
          toStatus: 'confirmed',
          requireNotExpiredAt: now,
          session,
        });

        if (!updated) {
          const existing = await repository.findById(bookingId, session);
          if (!existing || existing.driverId.toHexString() !== driverId) {
            throw new AppError('NOT_FOUND', 'Booking not found');
          }
          if (existing.status === 'confirmed') {
            return { booking: toBookingDto(existing), replayed: true };
          }
          if (
            existing.status === 'awaiting_driver' &&
            existing.expiresAt &&
            existing.expiresAt.getTime() <= now.getTime()
          ) {
            throw new AppError('CONFLICT', 'Booking request has expired');
          }
          throw new AppError(
            'CONFLICT',
            `Booking cannot be accepted from status "${existing.status}"`,
          );
        }

        await capacity.confirmReservation({ bookingId, session });
        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.confirmed',
            aggregateType: 'booking',
            aggregateId: bookingId,
            dedupeKey: `booking.confirmed:${bookingId}`,
            payload: {
              bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId,
              passengerId: updated.passengerId.toHexString(),
              seats: updated.seats,
            },
          },
          session,
        );

        return { booking: toBookingDto(updated), replayed: false };
      }, outerSession);
    },

    async rejectBooking(driverId, bookingId, reason, outerSession) {
      assertObjectId(driverId, 'driverId');
      assertObjectId(bookingId, 'bookingId');
      const trimmedReason = reason?.trim();

      return repository.runInTransaction(async (session) => {
        const updated = await repository.transitionIfStatus({
          bookingId,
          driverId,
          fromStatuses: ['awaiting_driver'],
          toStatus: 'rejected',
          set: {
            paymentStatus: 'not_due',
            cancelledBy: 'driver',
            ...(trimmedReason ? { cancelReason: trimmedReason } : {}),
          },
          session,
        });

        if (!updated) {
          const existing = await repository.findById(bookingId, session);
          if (!existing || existing.driverId.toHexString() !== driverId) {
            throw new AppError('NOT_FOUND', 'Booking not found');
          }
          if (existing.status === 'rejected') {
            return { booking: toBookingDto(existing), replayed: true };
          }
          throw new AppError(
            'CONFLICT',
            `Booking cannot be rejected from status "${existing.status}"`,
          );
        }

        await capacity.releaseReservation({ bookingId, allowedStatuses: ['held'], session });
        await walletHolds.releaseHold({
          bookingId,
          description: trimmedReason
            ? `Booking rejected by driver: ${trimmedReason}`
            : 'Booking rejected by driver',
          session,
        });
        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.rejected',
            aggregateType: 'booking',
            aggregateId: bookingId,
            dedupeKey: `booking.rejected:${bookingId}`,
            payload: {
              bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId,
              passengerId: updated.passengerId.toHexString(),
              ...(trimmedReason ? { reason: trimmedReason } : {}),
            },
          },
          session,
        );

        return { booking: toBookingDto(updated), replayed: false };
      }, outerSession);
    },

    async expirePendingBookings(options = {}) {
      const maxBatchSize = Math.min(
        MAX_BOOKING_EXPIRY_BATCH,
        Math.max(1, options.maxBatchSize ?? DEFAULT_BOOKING_EXPIRY_BATCH),
      );
      const now = clock.now();
      const candidates = await repository.findExpiredPending(now, maxBatchSize);

      const expiredBookingIds: string[] = [];
      const skippedBookingIds: string[] = [];
      const failed: { bookingId: string; reason: string }[] = [];

      for (const candidate of candidates) {
        const bookingId = candidate._id.toHexString();
        try {
          const expired = await repository.runInTransaction(async (session) => {
            const updated = await repository.transitionIfStatus({
              bookingId,
              fromStatuses: PENDING_APPROVAL_STATUSES,
              toStatus: 'expired',
              requireExpiredAt: now,
              set: { paymentStatus: 'not_due' },
              session,
            });
            if (!updated) return false;

            await capacity.releaseReservation({ bookingId, allowedStatuses: ['held'], session });
            await walletHolds.releaseHold({
              bookingId,
              allowExpiredOnly: true,
              description: 'Booking request timed out',
              session,
            });
            await repository.insertOutboxEventIdempotent(
              {
                eventType: 'booking.expired',
                aggregateType: 'booking',
                aggregateId: bookingId,
                dedupeKey: `booking.expired:${bookingId}`,
                payload: {
                  bookingId,
                  bookingCode: updated.bookingCode,
                  rideId: updated.rideId.toHexString(),
                  driverId: updated.driverId.toHexString(),
                  passengerId: updated.passengerId.toHexString(),
                },
              },
              session,
            );
            return true;
          });

          if (expired) expiredBookingIds.push(bookingId);
          else skippedBookingIds.push(bookingId);
        } catch (error) {
          failed.push({
            bookingId,
            reason: error instanceof Error ? error.message : 'Unexpected expiry error',
          });
        }
      }

      return { expiredBookingIds, skippedBookingIds, failed };
    },
  };
}
