import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { systemClock } from '@/utils/date.js';
import { toBookingDto } from '../helpers/booking-mapper.helper.js';
import { calculateFinalFareSnapshot } from '../helpers/fare-finalization.helper.js';
import type {
  BookingCompletionDependencies,
  BookingCompletionService,
  CompleteBookingResult,
} from '../interfaces/bookings.interface.js';
import type { BookingDocument } from '../models/booking.model.js';
import { createBookingCompletionRepository } from '../repositories/booking-lifecycle.repository.js';

function replayCompletedBooking(doc: BookingDocument): CompleteBookingResult {
  const finalSnap = doc.finalFareSnapshot ?? doc.fareSnapshot;
  const heldFarePaise = doc.fareSnapshot.totalPassengerPayablePaise;
  const finalFarePaise = finalSnap.totalPassengerPayablePaise;
  const aboveHoldPaise = doc.aboveHoldPaise ?? Math.max(0, finalFarePaise - heldFarePaise);
  return {
    booking: toBookingDto(doc),
    finalFarePaise,
    heldFarePaise,
    unusedHoldPaise: Math.max(0, heldFarePaise - finalFarePaise),
    aboveHoldPaise,
    requiresSettlementException: aboveHoldPaise > 0,
    replayed: true,
  };
}

/**
 * Marks a `picked_up` booking as `completed`, computes the final integer-paise fare snapshot
 * without mutating the original booking quote snapshot, protects against duplicate completion,
 * and emits `booking.completed` for asynchronous settlement.
 */
export function createBookingCompletionService(
  deps: BookingCompletionDependencies = {},
): BookingCompletionService {
  const repository = deps.repository ?? deps.store ?? createBookingCompletionRepository();
  const clock = deps.clock ?? systemClock;

  return {
    async completeDrop(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();

      return repository.runInTransaction(async (session) => {
        const existing = await repository.findById(input.bookingId, session);
        if (!existing || existing.driverId.toHexString() !== input.driverId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'completed') {
          return replayCompletedBooking(existing);
        }
        if (existing.status !== 'picked_up') {
          throw new AppError(
            'CONFLICT',
            `Booking cannot be completed from status "${existing.status}"`,
          );
        }

        const actualDistanceMeters = input.actualDistanceMeters ?? existing.segmentDistanceMeters;
        const { snapshot, unusedHoldPaise, aboveHoldPaise } = calculateFinalFareSnapshot({
          quoted: existing.fareSnapshot,
          actualDistanceMeters,
          clock: { now: () => now },
        });

        const updated = await repository.markCompletedIfPickedUp({
          bookingId: input.bookingId,
          driverId: input.driverId,
          actualDistanceMeters,
          finalFareSnapshot: snapshot,
          aboveHoldPaise,
          completedAt: now,
          session,
        });
        if (!updated) {
          const latest = await repository.findById(input.bookingId, session);
          if (latest?.status === 'completed') {
            return replayCompletedBooking(latest);
          }
          throw new AppError('CONFLICT', 'Booking status changed concurrently; retry');
        }

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.completed',
            aggregateType: 'booking',
            aggregateId: input.bookingId,
            dedupeKey: `booking.completed:${input.bookingId}`,
            payload: {
              bookingId: input.bookingId,
              bookingCode: updated.bookingCode,
              rideId: updated.rideId.toHexString(),
              driverId: input.driverId,
              passengerId: updated.passengerId.toHexString(),
              heldFarePaise: updated.fareSnapshot.totalPassengerPayablePaise,
              finalFarePaise: snapshot.totalPassengerPayablePaise,
              unusedHoldPaise,
              aboveHoldPaise,
              commissionPaise: snapshot.commissionPaise,
              driverEarningPaise: snapshot.driverEarningPaise,
              completedAt: now.toISOString(),
            },
          },
          session,
        );

        return {
          booking: toBookingDto(updated),
          finalFarePaise: snapshot.totalPassengerPayablePaise,
          heldFarePaise: updated.fareSnapshot.totalPassengerPayablePaise,
          unusedHoldPaise,
          aboveHoldPaise,
          requiresSettlementException: aboveHoldPaise > 0,
          replayed: false,
        };
      }, input.session);
    },
  };
}
