import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { BookingStatus } from '../../types/enums.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import { DriverProfileModel } from '../driver/driver.model.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import type { WalletHoldService } from '../wallet/wallet-hold.service.js';
import { BookingModel, type BookingDocument } from './booking.model.js';
import type { BookingView } from './booking.service.js';

export const DRIVER_CANCELLABLE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'awaiting_driver',
  'confirmed',
  'picked_up',
];
/** Admin alert payload sets `escalateForSuspension: true` once strike count reaches this threshold. */
export const DRIVER_STRIKE_ESCALATION_THRESHOLD = 3;
export const MAX_RIDE_BOOKINGS_CANCEL_BATCH = 100;

export interface DriverCancelBookingResult {
  booking: BookingView;
  refundPaise: number;
  strikeCount: number | null;
  escalateForSuspension: boolean;
  replayed: boolean;
}

export interface DriverCancelRideBookingsResult {
  rideId: string;
  cancelledBookingIds: string[];
  alreadyCancelledBookingIds: string[];
  totalReleasedPaise: number;
  strikeAdded: boolean;
  strikeCount: number | null;
  escalateForSuspension: boolean;
}

export interface DriverCancellationStore {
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

function assertReason(raw: string): string {
  const reason = raw.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new AppError('VALIDATION_ERROR', 'Cancellation reason must be 3 to 500 characters');
  }
  return reason;
}

function toView(doc: BookingDocument): BookingView {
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

const defaultStore: DriverCancellationStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async findBookingById(bookingId, session) {
    return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
  },
  async findActiveBookingsByRide(rideId, driverId, limit, session) {
    return BookingModel.find({
      rideId: new Types.ObjectId(rideId),
      driverId: new Types.ObjectId(driverId),
      status: { $in: [...DRIVER_CANCELLABLE_BOOKING_STATUSES] },
    })
      .sort({ _id: 1 })
      .limit(limit)
      .session(session)
      .lean<BookingDocument[]>()
      .exec();
  },
  async cancelIfDriverCancellable({ bookingId, driverId, reason, refundPaise, session }) {
    return BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        driverId: new Types.ObjectId(driverId),
        status: { $in: [...DRIVER_CANCELLABLE_BOOKING_STATUSES] },
      },
      {
        $set: {
          status: 'cancelled_by_driver',
          cancelledBy: 'driver',
          cancelReason: reason,
          cancellationFeePaise: 0,
          refundPaise,
          paymentStatus: 'not_due',
        },
      },
      { session, returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
  },
  async incrementDriverStrike(driverId, session) {
    const updated = await DriverProfileModel.findOneAndUpdate(
      { userId: new Types.ObjectId(driverId) },
      { $inc: { cancellationStrikeCount: 1 } },
      { session, returnDocument: 'after' },
    )
      .lean<{ cancellationStrikeCount: number }>()
      .exec();
    if (!updated) {
      throw new AppError(
        'CONFLICT',
        'Driver profile not found while recording cancellation strike',
      );
    }
    return updated.cancellationStrikeCount;
  },
  async getDriverStrikeCount(driverId, session) {
    const profile = await DriverProfileModel.findOne({ userId: new Types.ObjectId(driverId) })
      .select({ cancellationStrikeCount: 1 })
      .session(session)
      .lean<{ cancellationStrikeCount: number }>()
      .exec();
    return profile ? profile.cancellationStrikeCount : null;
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

export interface DriverCancellationDependencies {
  capacity: Pick<CapacityService, 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold'>;
  store?: DriverCancellationStore;
}

export interface DriverCancellationService {
  cancelBooking(input: {
    driverId: string;
    bookingId: string;
    reason: string;
    session?: ClientSession | undefined;
  }): Promise<DriverCancelBookingResult>;
  /**
   * Cancels all active bookings on a driver-cancelled ride inside one transaction, releasing
   * 100% of passenger holds and segment seats, adding **one** strike for the ride cancellation
   * (only if bookings were affected), and emitting one consolidated Admin alert.
   */
  cancelRideBookings(input: {
    driverId: string;
    rideId: string;
    reason: string;
    session?: ClientSession | undefined;
  }): Promise<DriverCancelRideBookingsResult>;
}

export function createDriverCancellationService(
  deps: DriverCancellationDependencies,
): DriverCancellationService {
  const { capacity, walletHolds } = deps;
  const store = deps.store ?? defaultStore;

  return {
    async cancelBooking(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.bookingId, 'bookingId');
      const reason = assertReason(input.reason);

      return store.runInTransaction(async (session) => {
        const existing = await store.findBookingById(input.bookingId, session);
        if (!existing || existing.driverId.toHexString() !== input.driverId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'cancelled_by_driver') {
          const strikeCount = await store.getDriverStrikeCount(input.driverId, session);
          return {
            booking: toView(existing),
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
        const updated = await store.cancelIfDriverCancellable({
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

        const strikeCount = await store.incrementDriverStrike(input.driverId, session);
        const escalateForSuspension = strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD;

        await store.insertOutboxEventIdempotent(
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
        await store.insertOutboxEventIdempotent(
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
          booking: toView(updated),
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

      return store.runInTransaction(async (session) => {
        const active = await store.findActiveBookingsByRide(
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
          const updated = await store.cancelIfDriverCancellable({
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
          await store.insertOutboxEventIdempotent(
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
          const strikeCount = await store.getDriverStrikeCount(input.driverId, session);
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

        const strikeCount = await store.incrementDriverStrike(input.driverId, session);
        const escalateForSuspension = strikeCount >= DRIVER_STRIKE_ESCALATION_THRESHOLD;

        await store.insertOutboxEventIdempotent(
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
