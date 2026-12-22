import { Types, type ClientSession } from 'mongoose';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { BookingStatus } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';
import {
  buildPageMeta,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '../../utils/pagination.js';
import type { CapacityService } from '../capacity/capacity.service.js';
import { OutboxEventModel } from '../payments/outbox-event.model.js';
import type { WalletHoldService } from '../wallet/wallet-hold.service.js';
import { PENDING_APPROVAL_STATUSES } from './booking-status.js';
import { BookingModel, type BookingDocument } from './booking.model.js';
import type { BookingView } from './booking.service.js';

export const DEFAULT_BOOKING_EXPIRY_BATCH = 100;
export const MAX_BOOKING_EXPIRY_BATCH = 500;

export interface BookingActionResult {
  booking: BookingView;
  replayed: boolean;
}

export interface ExpireBookingsResult {
  expiredBookingIds: string[];
  skippedBookingIds: string[];
  failed: { bookingId: string; reason: string }[];
}

export interface BookingApprovalStore {
  runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    session?: ClientSession,
  ): Promise<T>;
  listPendingForDriver(input: {
    driverId: string;
    now: Date;
    page: PageQuery;
  }): Promise<{ docs: BookingDocument[]; total: number }>;
  findById(bookingId: string, session?: ClientSession): Promise<BookingDocument | null>;
  findExpiredPending(now: Date, limit: number): Promise<BookingDocument[]>;
  transitionIfStatus(input: {
    bookingId: string;
    driverId?: string | undefined;
    fromStatuses: readonly BookingStatus[];
    toStatus: BookingStatus;
    requireNotExpiredAt?: Date | undefined;
    requireExpiredAt?: Date | undefined;
    set?: Record<string, unknown> | undefined;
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

const defaultStore: BookingApprovalStore = {
  async runInTransaction(work, session) {
    if (session) return work(session);
    return inTransaction(work);
  },

  async listPendingForDriver({ driverId, now, page }) {
    const filter = {
      driverId: new Types.ObjectId(driverId),
      status: 'awaiting_driver' as const,
      expiresAt: { $gt: now },
    };
    const { skip, limit } = toSkipLimit(page);
    const [docs, total] = await Promise.all([
      BookingModel.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean<BookingDocument[]>()
        .exec(),
      BookingModel.countDocuments(filter).exec(),
    ]);
    return { docs, total };
  },

  async findById(bookingId, session) {
    return BookingModel.findById(bookingId)
      .session(session ?? null)
      .lean<BookingDocument>()
      .exec();
  },

  async findExpiredPending(now, limit) {
    // Uses migration v1 partial index `bookings.expiry_pending_partial`.
    return BookingModel.find({
      status: { $in: [...PENDING_APPROVAL_STATUSES] },
      expiresAt: { $lte: now },
    })
      .sort({ expiresAt: 1, _id: 1 })
      .limit(limit)
      .lean<BookingDocument[]>()
      .exec();
  },

  async transitionIfStatus({
    bookingId,
    driverId,
    fromStatuses,
    toStatus,
    requireNotExpiredAt,
    requireExpiredAt,
    set,
    session,
  }) {
    const filter: Record<string, unknown> = {
      _id: new Types.ObjectId(bookingId),
      status: { $in: [...fromStatuses] },
    };
    if (driverId) filter['driverId'] = new Types.ObjectId(driverId);
    if (requireNotExpiredAt) filter['expiresAt'] = { $gt: requireNotExpiredAt };
    if (requireExpiredAt) filter['expiresAt'] = { $lte: requireExpiredAt };

    return BookingModel.findOneAndUpdate(
      filter,
      { $set: { status: toStatus, ...set } },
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

export interface BookingApprovalServiceDependencies {
  capacity: Pick<CapacityService, 'confirmReservation' | 'releaseReservation'>;
  walletHolds: Pick<WalletHoldService, 'releaseHold'>;
  store?: BookingApprovalStore;
  clock?: Clock;
}

export interface BookingApprovalService {
  listDriverRequests(
    driverId: string,
    page: PageQuery,
  ): Promise<{ items: BookingView[]; meta: PageMeta }>;
  acceptBooking(
    driverId: string,
    bookingId: string,
    session?: ClientSession,
  ): Promise<BookingActionResult>;
  rejectBooking(
    driverId: string,
    bookingId: string,
    reason?: string,
    session?: ClientSession,
  ): Promise<BookingActionResult>;
  expirePendingBookings(options?: { maxBatchSize?: number }): Promise<ExpireBookingsResult>;
}

/**
 * Handles driver approval (`accept`), rejection (`reject`), and timeout expiry (`expirePendingBookings`)
 * with conditional atomic state transitions and transactional outbox notification events.
 * Every race between driver approval and expiry job is resolved safely inside MongoDB.
 */
export function createBookingApprovalService(
  deps: BookingApprovalServiceDependencies,
): BookingApprovalService {
  const { capacity, walletHolds } = deps;
  const store = deps.store ?? defaultStore;
  const clock = deps.clock ?? systemClock;

  return {
    async listDriverRequests(driverId, page) {
      assertObjectId(driverId, 'driverId');
      const { docs, total } = await store.listPendingForDriver({
        driverId,
        now: clock.now(),
        page,
      });
      return {
        items: docs.map(toView),
        meta: buildPageMeta(page, total),
      };
    },

    async acceptBooking(driverId, bookingId, outerSession) {
      assertObjectId(driverId, 'driverId');
      assertObjectId(bookingId, 'bookingId');
      const now = clock.now();

      return store.runInTransaction(async (session) => {
        const updated = await store.transitionIfStatus({
          bookingId,
          driverId,
          fromStatuses: ['awaiting_driver'],
          toStatus: 'confirmed',
          requireNotExpiredAt: now,
          session,
        });

        if (!updated) {
          const existing = await store.findById(bookingId, session);
          if (!existing || existing.driverId.toHexString() !== driverId) {
            throw new AppError('NOT_FOUND', 'Booking not found');
          }
          if (existing.status === 'confirmed') {
            return { booking: toView(existing), replayed: true };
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
        await store.insertOutboxEventIdempotent(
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

        return { booking: toView(updated), replayed: false };
      }, outerSession);
    },

    async rejectBooking(driverId, bookingId, reason, outerSession) {
      assertObjectId(driverId, 'driverId');
      assertObjectId(bookingId, 'bookingId');
      const trimmedReason = reason?.trim();

      return store.runInTransaction(async (session) => {
        const updated = await store.transitionIfStatus({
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
          const existing = await store.findById(bookingId, session);
          if (!existing || existing.driverId.toHexString() !== driverId) {
            throw new AppError('NOT_FOUND', 'Booking not found');
          }
          if (existing.status === 'rejected') {
            return { booking: toView(existing), replayed: true };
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
        await store.insertOutboxEventIdempotent(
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

        return { booking: toView(updated), replayed: false };
      }, outerSession);
    },

    async expirePendingBookings(options = {}) {
      const maxBatchSize = Math.min(
        MAX_BOOKING_EXPIRY_BATCH,
        Math.max(1, options.maxBatchSize ?? DEFAULT_BOOKING_EXPIRY_BATCH),
      );
      const now = clock.now();
      const candidates = await store.findExpiredPending(now, maxBatchSize);

      const expiredBookingIds: string[] = [];
      const skippedBookingIds: string[] = [];
      const failed: { bookingId: string; reason: string }[] = [];

      for (const candidate of candidates) {
        const bookingId = candidate._id.toHexString();
        try {
          const expired = await store.runInTransaction(async (session) => {
            const updated = await store.transitionIfStatus({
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
            await store.insertOutboxEventIdempotent(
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
