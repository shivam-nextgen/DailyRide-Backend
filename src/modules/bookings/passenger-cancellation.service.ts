import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { BookingStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import { RideModel, type RideDocument } from '../rides/ride.model.js';
import type { WalletHoldService } from '../wallet/wallet-hold.service.js';
import { BookingModel, type BookingDocument } from './booking.model.js';
import type { BookingView } from './booking.service.js';
import {
  calculatePassengerCancellation,
  DEFAULT_PASSENGER_CANCELLATION_POLICY,
  type CancellationTier,
  type PassengerCancellationPolicy,
} from './cancellation-policy.js';

export const PASSENGER_CANCELLABLE_STATUSES: readonly BookingStatus[] = [
  'pending',
  'awaiting_driver',
  'confirmed',
];

export interface PassengerCancelResult {
  booking: BookingView;
  tier: CancellationTier | null;
  cancellationFeePaise: number;
  refundPaise: number;
  replayed: boolean;
}

export interface PassengerCancellationStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findBookingById(bookingId: string, session: ClientSession): Promise<BookingDocument | null>;
  findRideById(rideId: string, session: ClientSession): Promise<RideDocument | null>;
  cancelIfCancellable(input: {
    bookingId: string;
    passengerId: string;
    reason?: string | undefined;
    cancellationFeePaise: number;
    refundPaise: number;
    paymentStatus: 'not_due' | 'partially_refunded';
    session: ClientSession;
  }): Promise<BookingDocument | null>;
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

const defaultStore: PassengerCancellationStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async findBookingById(bookingId, session) {
    return BookingModel.findById(bookingId).session(session).lean<BookingDocument>().exec();
  },
  async findRideById(rideId, session) {
    return RideModel.findById(rideId).session(session).lean<RideDocument>().exec();
  },
  async cancelIfCancellable({
    bookingId,
    passengerId,
    reason,
    cancellationFeePaise,
    refundPaise,
    paymentStatus,
    session,
  }) {
    const setFields: Record<string, unknown> = {
      status: 'cancelled_by_passenger',
      cancelledBy: 'passenger',
      cancellationFeePaise,
      refundPaise,
      paymentStatus,
    };
    if (reason) setFields['cancelReason'] = reason;
    return BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        passengerId: new Types.ObjectId(passengerId),
        status: { $in: [...PASSENGER_CANCELLABLE_STATUSES] },
      },
      { $set: setFields },
      { session, returnDocument: 'after' },
    )
      .lean<BookingDocument>()
      .exec();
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

export interface PassengerCancellationDependencies {
  capacity: Pick<CapacityService, 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold' | 'settleHold'>;
  policy?: PassengerCancellationPolicy;
  store?: PassengerCancellationStore;
  clock?: Clock;
}

export interface PassengerCancellationService {
  cancel(input: {
    passengerId: string;
    bookingId: string;
    reason?: string | undefined;
    session?: ClientSession | undefined;
  }): Promise<PassengerCancelResult>;
}

export function createPassengerCancellationService(
  deps: PassengerCancellationDependencies,
): PassengerCancellationService {
  const { capacity, walletHolds } = deps;
  const policy = deps.policy ?? DEFAULT_PASSENGER_CANCELLATION_POLICY;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async cancel(input) {
      assertObjectId(input.passengerId, 'passengerId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();
      const trimmedReason = input.reason?.trim();

      return store.runInTransaction(async (session) => {
        const existing = await store.findBookingById(input.bookingId, session);
        if (!existing || existing.passengerId.toHexString() !== input.passengerId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'cancelled_by_passenger') {
          return {
            booking: toView(existing),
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

        const ride = await store.findRideById(existing.rideId.toHexString(), session);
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

        const updated = await store.cancelIfCancellable({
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

        await store.insertOutboxEventIdempotent(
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
          booking: toView(updated),
          tier: decision.tier,
          cancellationFeePaise: decision.cancellationFeePaise,
          refundPaise: decision.refundPaise,
          replayed: false,
        };
      }, input.session);
    },
  };
}
