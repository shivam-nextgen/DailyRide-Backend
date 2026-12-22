import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { DriverProfileModel } from '../driver/driver.model.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import { remainingHeldPaise, type WalletHoldService } from '../wallet/wallet-hold.service.js';
import type { WalletService } from '../wallet/wallet.service.js';
import { BookingModel, type BookingDocument } from './booking.model.js';

export type SettlementOutcome = 'settled' | 'already_settled' | 'exception';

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

export interface SettlementStore {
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
    input: {
      eventType: string;
      aggregateType: string;
      aggregateId: string;
      dedupeKey: string;
      payload: Record<string, unknown>;
    },
    session: ClientSession,
  ): Promise<void>;
}

function assertObjectId(value: string, fieldName: string): void {
  if (!Types.ObjectId.isValid(value)) {
    throw new AppError('VALIDATION_ERROR', `${fieldName} must be a valid identifier`);
  }
}

const defaultStore: SettlementStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async findBookingById(bookingId, session) {
    return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
  },
  async markBookingPaidIfHeld(bookingId, session) {
    return BookingModel.findOneAndUpdate(
      { _id: new Types.ObjectId(bookingId), status: 'completed', paymentStatus: 'held' },
      { $set: { paymentStatus: 'paid' } },
      { session, returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
  },
  async markBookingExceptionIfHeld(bookingId, aboveHoldPaise, session) {
    return BookingModel.findOneAndUpdate(
      { _id: new Types.ObjectId(bookingId), status: 'completed', paymentStatus: 'held' },
      { $set: { paymentStatus: 'settlement_exception', aboveHoldPaise } },
      { session, returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
  },
  async incrementDriverRideStats(driverId, earningPaise, session) {
    await DriverProfileModel.updateOne(
      { userId: new Types.ObjectId(driverId) },
      { $inc: { totalRides: 1, totalEarningsPaise: earningPaise } },
      { session },
    ).exec();
  },
  async insertOutboxEventIdempotent(input, session) {
    await OutboxEventModel.updateOne(
      { dedupeKey: input.dedupeKey },
      {
        $setOnInsert: {
          eventType: input.eventType,
          aggregateType: input.aggregateType,
          aggregateId: input.aggregateId,
          dedupeKey: input.dedupeKey,
          payload: input.payload,
          status: 'pending',
          attempts: 0,
        },
      },
      { upsert: true, session },
    ).exec();
  },
};

export interface SettlementServiceDependencies {
  wallet: Pick<WalletService, 'recordLedgerEntry'>;
  walletHolds: Pick<WalletHoldService, 'getHoldByBookingId' | 'settleHold' | 'markException'>;
  store?: SettlementStore;
}

export interface SettlementService {
  settleCompletedBooking(input: {
    bookingId: string;
    session?: ClientSession | undefined;
  }): Promise<SettleCompletedBookingResult>;
}

/**
 * Settles a completed booking strictly against held passenger wallet funds (F12):
 *   1. Verifies `finalFarePaise <= remainingHeldPaise`.
 *   2. If `finalFarePaise > remainingHeldPaise`, **never overdraws** and **never credits driver**:
 *      marks booking `settlement_exception` + hold `exception` and emits `admin.settlement_exception`.
 *   3. Otherwise, inside one transaction:
 *      - Settles exact `finalFarePaise` from held funds and releases unused remainder (F02/F08).
 *      - Credits driver wallet with `driverEarningPaise` ONLY AFTER passenger settlement succeeds.
 *      - Increments driver ride stats (`totalRides`, `totalEarningsPaise`).
 *      - Marks booking `paymentStatus: 'paid'` and emits `booking.settled`.
 *   4. Completely idempotent (`settle:<bookingId>`, `earning:<bookingId>`, `paymentStatus` guard).
 */
export function createSettlementService(deps: SettlementServiceDependencies): SettlementService {
  const { wallet, walletHolds } = deps;
  const store = deps.store ?? defaultStore;

  return {
    async settleCompletedBooking(input) {
      assertObjectId(input.bookingId, 'bookingId');

      return store.runInTransaction(async (session) => {
        const booking = await store.findBookingById(input.bookingId, session);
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

        // Above-hold rule: NEVER silently overdraw passenger wallet or credit unpaid earnings!
        if (finalFarePaise > remaining) {
          const aboveHoldPaise = finalFarePaise - remaining;
          await walletHolds.markException({ bookingId: input.bookingId, session });
          await store.markBookingExceptionIfHeld(input.bookingId, aboveHoldPaise, session);
          await store.insertOutboxEventIdempotent(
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

        // Step 2: Credit driver net earnings ONLY AFTER passenger settlement succeeds.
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

        await store.incrementDriverRideStats(
          booking.driverId.toHexString(),
          finalSnap.driverEarningPaise,
          session,
        );

        const updatedBooking = await store.markBookingPaidIfHeld(input.bookingId, session);
        if (!updatedBooking) {
          throw new AppError('CONFLICT', 'Booking payment status changed concurrently');
        }

        await store.insertOutboxEventIdempotent(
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
