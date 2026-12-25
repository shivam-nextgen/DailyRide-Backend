import { assertObjectId } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { remainingHeldPaise } from '@/modules/wallet/index.js';
import type {
  SettlementService,
  SettlementServiceDependencies,
} from '../interfaces/bookings.interface.js';
import { createSettlementRepository } from '../repositories/booking-cancellation-settlement.repository.js';

/**
 * Settles a completed booking strictly against held passenger wallet funds:
 *   1. Verifies `finalFarePaise <= remainingHeldPaise`.
 *   2. If `finalFarePaise > remainingHeldPaise`, never overdraws and never credits driver:
 *      marks booking `settlement_exception` + hold `exception` and emits `admin.settlement_exception`.
 *   3. Otherwise, inside one transaction:
 *      - Settles exact `finalFarePaise` from held funds and releases unused remainder.
 *      - Credits driver wallet with `driverEarningPaise` only after passenger settlement succeeds.
 *      - Increments driver ride stats (`totalRides`, `totalEarningsPaise`).
 *      - Marks booking `paymentStatus: 'paid'` and emits `booking.settled`.
 *   4. Completely idempotent (`settle:<bookingId>`, `earning:<bookingId>`, `paymentStatus` guard).
 */
export function createSettlementService(deps: SettlementServiceDependencies): SettlementService {
  const { wallet, walletHolds } = deps;
  const repository = deps.repository ?? deps.store ?? createSettlementRepository();

  return {
    async settleCompletedBooking(input) {
      assertObjectId(input.bookingId, 'bookingId');

      return repository.runInTransaction(async (session) => {
        const booking = await repository.findBookingById(input.bookingId, session);
        if (!booking) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }

        const finalSnap = booking.finalFareSnapshot ?? booking.fareSnapshot;
        const heldSnap = booking.fareSnapshot;
        const finalFarePaise = finalSnap.totalPassengerPayablePaise;
        const heldFarePaise = heldSnap.totalPassengerPayablePaise;

        if (booking.paymentStatus === 'paid') {
          return {
            bookingId: input.bookingId,
            outcome: 'already_settled',
            finalFarePaise,
            heldFarePaise,
            settledPaise: finalFarePaise,
            releasedRemainderPaise: 0,
            commissionPaise: finalSnap.commissionPaise,
            taxPaise: finalSnap.taxPaise,
            driverEarningPaise: finalSnap.driverEarningPaise,
            aboveHoldPaise: 0,
            replayed: true,
          };
        }

        if (booking.paymentStatus === 'settlement_exception') {
          const above = booking.aboveHoldPaise ?? Math.max(0, finalFarePaise - heldFarePaise);
          return {
            bookingId: input.bookingId,
            outcome: 'exception',
            finalFarePaise,
            heldFarePaise,
            settledPaise: 0,
            releasedRemainderPaise: 0,
            commissionPaise: 0,
            taxPaise: 0,
            driverEarningPaise: 0,
            aboveHoldPaise: above,
            replayed: true,
          };
        }

        if (booking.status !== 'completed') {
          throw new AppError(
            'CONFLICT',
            `Only completed bookings can be settled (current: "${booking.status}")`,
          );
        }
        if (booking.paymentStatus !== 'held') {
          throw new AppError(
            'CONFLICT',
            `Booking cannot be settled from paymentStatus "${booking.paymentStatus}"`,
          );
        }

        // Exact integer-paise conservation guard before touching any ledger.
        if (
          finalSnap.commissionPaise + finalSnap.taxPaise + finalSnap.driverEarningPaise !==
          finalFarePaise
        ) {
          throw new AppError('INTERNAL_ERROR', 'Final fare split does not reconcile');
        }

        const hold = await walletHolds.getHoldByBookingId(input.bookingId, session);
        if (!hold) {
          throw new AppError('CONFLICT', 'Wallet hold missing for completed booking');
        }
        const remaining = remainingHeldPaise({
          estimatedFarePaise: hold.estimatedFarePaise,
          releasedPaise: hold.releasedPaise,
          settledFarePaise: hold.settledFarePaise ?? undefined,
        });

        // Above-hold rule: never silently overdraw passenger wallet or credit unpaid earnings.
        if (finalFarePaise > remaining) {
          const aboveHoldPaise = finalFarePaise - remaining;
          await walletHolds.markException({ bookingId: input.bookingId, session });
          await repository.markBookingExceptionIfHeld(input.bookingId, aboveHoldPaise, session);
          await repository.insertOutboxEventIdempotent(
            {
              eventType: 'admin.settlement_exception',
              aggregateType: 'booking',
              aggregateId: input.bookingId,
              dedupeKey: `admin.settlement_exception:${input.bookingId}`,
              payload: {
                bookingId: input.bookingId,
                bookingCode: booking.bookingCode,
                rideId: booking.rideId.toHexString(),
                driverId: booking.driverId.toHexString(),
                passengerId: booking.passengerId.toHexString(),
                finalFarePaise,
                remainingHeldPaise: remaining,
                aboveHoldPaise,
              },
            },
            session,
          );

          return {
            bookingId: input.bookingId,
            outcome: 'exception',
            finalFarePaise,
            heldFarePaise: remaining,
            settledPaise: 0,
            releasedRemainderPaise: 0,
            commissionPaise: 0,
            taxPaise: 0,
            driverEarningPaise: 0,
            aboveHoldPaise,
            replayed: false,
          };
        }

        // Step 1: Settle passenger wallet strictly against held funds & release unused remainder.
        const settleResult = await walletHolds.settleHold({
          bookingId: input.bookingId,
          settleAmountPaise: finalFarePaise,
          releaseRemainder: true,
          idempotencyKey: `settle:${input.bookingId}`,
          description: `Ride fare settlement (${booking.bookingCode})`,
          session,
        });

        // Step 2: Credit driver net earnings only after passenger settlement succeeds.
        if (finalSnap.driverEarningPaise > 0) {
          await wallet.recordLedgerEntry({
            userId: booking.driverId.toHexString(),
            ownerRole: 'driver',
            type: 'credit',
            source: 'ride_earning',
            amountPaise: finalSnap.driverEarningPaise,
            referenceType: 'booking',
            referenceId: input.bookingId,
            idempotencyKey: `earning:${input.bookingId}`,
            description: `Ride earning (${booking.bookingCode})`,
            session,
          });
        }

        await repository.incrementDriverRideStats(
          booking.driverId.toHexString(),
          finalSnap.driverEarningPaise,
          session,
        );

        const updatedBooking = await repository.markBookingPaidIfHeld(input.bookingId, session);
        if (!updatedBooking) {
          throw new AppError('CONFLICT', 'Booking payment status changed concurrently');
        }

        await repository.insertOutboxEventIdempotent(
          {
            eventType: 'booking.settled',
            aggregateType: 'booking',
            aggregateId: input.bookingId,
            dedupeKey: `booking.settled:${input.bookingId}`,
            payload: {
              bookingId: input.bookingId,
              bookingCode: booking.bookingCode,
              rideId: booking.rideId.toHexString(),
              driverId: booking.driverId.toHexString(),
              passengerId: booking.passengerId.toHexString(),
              finalFarePaise,
              releasedRemainderPaise: settleResult.releasedRemainderPaise,
              commissionPaise: finalSnap.commissionPaise,
              taxPaise: finalSnap.taxPaise,
              driverEarningPaise: finalSnap.driverEarningPaise,
            },
          },
          session,
        );

        return {
          bookingId: input.bookingId,
          outcome: 'settled',
          finalFarePaise,
          heldFarePaise: remaining,
          settledPaise: finalFarePaise,
          releasedRemainderPaise: settleResult.releasedRemainderPaise,
          commissionPaise: finalSnap.commissionPaise,
          taxPaise: finalSnap.taxPaise,
          driverEarningPaise: finalSnap.driverEarningPaise,
          aboveHoldPaise: 0,
          replayed: false,
        };
      }, input.session);
    },
  };
}
