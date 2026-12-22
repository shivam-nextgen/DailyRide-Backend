import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { systemClock, type Clock } from '../../utils/date.js';
import {
  applyBasisPoints,
  maxPaise,
  mulDivRound,
  paise,
  subtractPaise,
} from '../../utils/money.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import { SEGMENT_PRICING_VERSION } from '../rides/fare-quote.js';
import type { FareSnapshot } from './booking-quote.model.js';
import { BookingModel, type BookingDocument } from './booking.model.js';
import type { BookingView } from './booking.service.js';

export const MIN_ACTUAL_DISTANCE_METERS = 100;
export const MAX_ACTUAL_DISTANCE_METERS = 200_000;

export interface CompleteBookingInput {
  driverId: string;
  bookingId: string;
  /** Optional measured actual segment distance; defaults to booked `segmentDistanceMeters`. */
  actualDistanceMeters?: number | undefined;
  session?: ClientSession | undefined;
}

export interface CompleteBookingResult {
  booking: BookingView;
  finalFarePaise: number;
  heldFarePaise: number;
  unusedHoldPaise: number;
  aboveHoldPaise: number;
  requiresSettlementException: boolean;
  replayed: boolean;
}

export interface BookingCompletionStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  markCompletedIfPickedUp(input: {
    bookingId: string;
    driverId: string;
    actualDistanceMeters: number;
    finalFareSnapshot: FareSnapshot;
    aboveHoldPaise: number;
    completedAt: Date;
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

/**
 * Computes the final segment fare snapshot in exact integer paise using the booking's **frozen**
 * pricing terms (`fullRoutePricePerSeatPaise`, `minimumFarePaise`, `commissionBasisPoints`,
 * `cityConfigVersion`). Supports actual distances above the canonical distance cleanly without
 * throwing so F12 can flag `aboveHoldPaise > 0` as a `settlement_exception` rather than overdrawing.
 */
export function calculateFinalFareSnapshot(input: {
  quoted: FareSnapshot;
  actualDistanceMeters: number;
  clock?: Clock;
}): { snapshot: FareSnapshot; unusedHoldPaise: number; aboveHoldPaise: number } {
  const { quoted, actualDistanceMeters } = input;
  if (
    !Number.isSafeInteger(actualDistanceMeters) ||
    actualDistanceMeters < MIN_ACTUAL_DISTANCE_METERS ||
    actualDistanceMeters > MAX_ACTUAL_DISTANCE_METERS
  ) {
    throw new AppError(
      'VALIDATION_ERROR',
      `actualDistanceMeters must be an integer between ${String(MIN_ACTUAL_DISTANCE_METERS)} and ${String(MAX_ACTUAL_DISTANCE_METERS)}`,
    );
  }

  const clock = input.clock ?? systemClock;
  const fullFareAllSeats = BigInt(quoted.fullRoutePricePerSeatPaise) * BigInt(quoted.seats);
  const rawFarePaise = mulDivRound(
    Number(fullFareAllSeats),
    actualDistanceMeters,
    quoted.canonicalDistanceMeters,
  );
  const minimumTotalPaise = paise(quoted.minimumFarePaise);
  const farePaise = maxPaise(minimumTotalPaise, rawFarePaise);
  const commissionPaise = applyBasisPoints(farePaise, quoted.commissionBasisPoints);
  const taxPaise = paise(0);
  const driverEarningPaise = subtractPaise(subtractPaise(farePaise, commissionPaise), taxPaise);

  const heldFarePaise = quoted.totalPassengerPayablePaise;
  const unusedHoldPaise = Math.max(0, heldFarePaise - farePaise);
  const aboveHoldPaise = Math.max(0, farePaise - heldFarePaise);

  const snapshot: FareSnapshot = {
    fullRoutePricePerSeatPaise: quoted.fullRoutePricePerSeatPaise,
    segmentFraction: actualDistanceMeters / quoted.canonicalDistanceMeters,
    segmentDistanceMeters: actualDistanceMeters,
    canonicalDistanceMeters: quoted.canonicalDistanceMeters,
    seats: quoted.seats,
    rawFarePaise,
    minimumFarePaise: quoted.minimumFarePaise,
    minimumFareApplied: rawFarePaise < minimumTotalPaise,
    farePaise,
    commissionBasisPoints: quoted.commissionBasisPoints,
    commissionPercent: quoted.commissionPercent,
    commissionPaise,
    taxPaise,
    driverEarningPaise,
    totalPassengerPayablePaise: farePaise,
    currency: quoted.currency,
    cityConfigVersion: quoted.cityConfigVersion,
    pricingVersion: SEGMENT_PRICING_VERSION,
    calculatedAt: clock.now(),
  };

  return { snapshot, unusedHoldPaise, aboveHoldPaise };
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

const defaultStore: BookingCompletionStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },
  async findById(bookingId, session) {
    return BookingModel.findById(bookingId)
      .session(session ?? null)
      .lean<BookingDocument>()
      .exec();
  },
  async markCompletedIfPickedUp({
    bookingId,
    driverId,
    actualDistanceMeters,
    finalFareSnapshot,
    aboveHoldPaise,
    completedAt,
    session,
  }) {
    return BookingModel.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bookingId),
        driverId: new Types.ObjectId(driverId),
        status: 'picked_up',
      },
      {
        $set: {
          status: 'completed',
          droppedAt: completedAt,
          completedAt,
          actualDistanceMeters,
          finalFareSnapshot,
          aboveHoldPaise,
        },
      },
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

export interface BookingCompletionDependencies {
  store?: BookingCompletionStore;
  clock?: Clock;
}

export interface BookingCompletionService {
  completeDrop(input: CompleteBookingInput): Promise<CompleteBookingResult>;
}

/**
 * Marks a `picked_up` booking as `completed`, computes the final integer-paise fare snapshot
 * without mutating the original booking quote snapshot, protects against duplicate completion,
 * and emits `booking.completed` for F12 settlement.
 */
export function createBookingCompletionService(
  deps: BookingCompletionDependencies = {},
): BookingCompletionService {
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async completeDrop(input) {
      assertObjectId(input.driverId, 'driverId');
      assertObjectId(input.bookingId, 'bookingId');
      const now = clock.now();

      return store.runInTransaction(async (session) => {
        const existing = await store.findById(input.bookingId, session);
        if (!existing || existing.driverId.toHexString() !== input.driverId) {
          throw new AppError('NOT_FOUND', 'Booking not found');
        }
        if (existing.status === 'completed') {
          const finalSnap = existing.finalFareSnapshot ?? existing.fareSnapshot;
          const heldFarePaise = existing.fareSnapshot.totalPassengerPayablePaise;
          const finalFarePaise = finalSnap.totalPassengerPayablePaise;
          const aboveHoldPaise =
            existing.aboveHoldPaise ?? Math.max(0, finalFarePaise - heldFarePaise);
          return {
            booking: toView(existing),
            finalFarePaise,
            heldFarePaise,
            unusedHoldPaise: Math.max(0, heldFarePaise - finalFarePaise),
            aboveHoldPaise,
            requiresSettlementException: aboveHoldPaise > 0,
            replayed: true,
          };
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

        const updated = await store.markCompletedIfPickedUp({
          bookingId: input.bookingId,
          driverId: input.driverId,
          actualDistanceMeters,
          finalFareSnapshot: snapshot,
          aboveHoldPaise,
          completedAt: now,
          session,
        });
        if (!updated) {
          const latest = await store.findById(input.bookingId, session);
          if (latest?.status === 'completed') {
            const finalSnap = latest.finalFareSnapshot ?? latest.fareSnapshot;
            const heldFarePaise = latest.fareSnapshot.totalPassengerPayablePaise;
            const finalFarePaise = finalSnap.totalPassengerPayablePaise;
            const existingAbove =
              latest.aboveHoldPaise ?? Math.max(0, finalFarePaise - heldFarePaise);
            return {
              booking: toView(latest),
              finalFarePaise,
              heldFarePaise,
              unusedHoldPaise: Math.max(0, heldFarePaise - finalFarePaise),
              aboveHoldPaise: existingAbove,
              requiresSettlementException: existingAbove > 0,
              replayed: true,
            };
          }
          throw new AppError('CONFLICT', 'Booking status changed concurrently; retry');
        }

        await store.insertOutboxEventIdempotent(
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
          booking: toView(updated),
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
