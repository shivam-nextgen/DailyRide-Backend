import { jest } from '@jest/globals';
import { Types, type ClientSession } from 'mongoose';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import {
  createDriverCancellationService,
  type DriverCancellationStore,
} from '../../../src/modules/bookings/driver-cancellation.service.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';

function makeBooking(overrides: Partial<BookingDocument> = {}): BookingDocument {
  const now = new Date('2026-06-01T08:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-DRVCAN01',
    rideId: new Types.ObjectId(),
    driverId: new Types.ObjectId(),
    passengerId: new Types.ObjectId(),
    quoteId: new Types.ObjectId(),
    routeVersion: 1,
    seats: 1,
    pickup: {
      address: 'Start',
      location: { type: 'Point', coordinates: [72.83, 21.17] },
      snappedLocation: { type: 'Point', coordinates: [72.83, 21.17] },
      routeFraction: 0,
      offsetMeters: 0,
    },
    drop: {
      address: 'End',
      location: { type: 'Point', coordinates: [72.85, 21.17] },
      snappedLocation: { type: 'Point', coordinates: [72.85, 21.17] },
      routeFraction: 1,
      offsetMeters: 0,
    },
    segmentDistanceMeters: 2_000,
    segmentIndexes: [0, 1],
    fareSnapshot: {
      fullRoutePricePerSeatPaise: 10_000,
      segmentFraction: 1,
      segmentDistanceMeters: 2_000,
      canonicalDistanceMeters: 2_000,
      seats: 1,
      rawFarePaise: 10_000,
      minimumFarePaise: 2_000,
      minimumFareApplied: false,
      farePaise: 10_000,
      commissionBasisPoints: 500,
      commissionPercent: 5,
      commissionPaise: 500,
      taxPaise: 0,
      driverEarningPaise: 9_500,
      totalPassengerPayablePaise: 10_000,
      currency: 'INR',
      cityConfigVersion: 1,
      pricingVersion: 1,
      calculatedAt: now,
    },
    walletHoldId: new Types.ObjectId(),
    capacityReservationId: new Types.ObjectId(),
    paymentStatus: 'held',
    status: 'confirmed',
    idempotencyKey: 'idem-drvcancel-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createStore(initialBookings: BookingDocument[], initialStrikes = 0) {
  const state = {
    bookings: initialBookings.map((b) => ({ ...b })),
    strikes: initialStrikes,
    outbox: [] as OutboxEventDocument[],
  };
  const sessions = new WeakMap<object, typeof state>();
  const active = (s?: ClientSession) => (s && sessions.has(s) ? sessions.get(s)! : state);

  const store: DriverCancellationStore = {
    async runInTransaction(work, outer) {
      if (outer) return work(outer);
      const fake = {} as ClientSession;
      const working = {
        bookings: state.bookings.map((b) => ({ ...b })),
        strikes: state.strikes,
        outbox: state.outbox.map((o) => ({ ...o })),
      };
      sessions.set(fake, working);
      try {
        const result = await work(fake);
        state.bookings = working.bookings;
        state.strikes = working.strikes;
        state.outbox = working.outbox;
        return result;
      } finally {
        sessions.delete(fake);
      }
    },
    findBookingById: (id, s) =>
      Promise.resolve(active(s).bookings.find((b) => b._id.toHexString() === id) ?? null),
    findActiveBookingsByRide: (rideId, driverId, limit, s) =>
      Promise.resolve(
        active(s)
          .bookings.filter(
            (b) =>
              b.rideId.toHexString() === rideId &&
              b.driverId.toHexString() === driverId &&
              (b.status === 'awaiting_driver' ||
                b.status === 'confirmed' ||
                b.status === 'picked_up'),
          )
          .slice(0, limit),
      ),
    cancelIfDriverCancellable: ({ bookingId, driverId, reason, refundPaise, session }) => {
      const b = active(session).bookings.find(
        (item) =>
          item._id.toHexString() === bookingId &&
          item.driverId.toHexString() === driverId &&
          (item.status === 'awaiting_driver' ||
            item.status === 'confirmed' ||
            item.status === 'picked_up'),
      );
      if (!b) return Promise.resolve(null);
      Object.assign(b, {
        status: 'cancelled_by_driver',
        cancelledBy: 'driver',
        cancelReason: reason,
        cancellationFeePaise: 0,
        refundPaise,
        paymentStatus: 'not_due',
      });
      return Promise.resolve({ ...b });
    },
    incrementDriverStrike: (_driverId, s) => {
      active(s).strikes += 1;
      return Promise.resolve(active(s).strikes);
    },
    getDriverStrikeCount: (_driverId, s) => Promise.resolve(active(s).strikes),
    insertOutboxEventIdempotent: (input, s) => {
      const target = active(s);
      if (target.outbox.some((o) => o.dedupeKey === input.dedupeKey)) {
        return Promise.resolve();
      }
      target.outbox.push({
        _id: new Types.ObjectId(),
        ...input,
        status: 'pending',
        attempts: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return Promise.resolve();
    },
  };

  return { store, state };
}

describe('driver cancellation — 100% hold release, strike & Admin alert (F09)', () => {
  it('releases 100% hold and capacity, adds one strike, emits Admin alert, and deduplicates retries', async () => {
    const booking = makeBooking();
    const { store, state } = createStore([booking], 2); // reaches threshold 3 -> escalate!
    const releaseReservation = jest.fn(() => Promise.resolve({} as never));
    const releaseHold = jest.fn(() => Promise.resolve({} as never));

    const service = createDriverCancellationService({
      capacity: { releaseReservation },
      walletHolds: { releaseHold },
      store,
    });

    // IDOR check: another driver gets 404.
    await expect(
      service.cancelBooking({
        driverId: new Types.ObjectId().toHexString(),
        bookingId: booking._id.toHexString(),
        reason: 'Car breakdown',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const cancelled = await service.cancelBooking({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      reason: 'Car breakdown',
    });
    expect(cancelled).toMatchObject({
      refundPaise: 10_000,
      strikeCount: 3,
      escalateForSuspension: true,
      replayed: false,
    });
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    expect(releaseHold).toHaveBeenCalledTimes(1);
    expect(state.outbox.map((o) => o.eventType)).toEqual([
      'booking.cancelled_by_driver',
      'admin.driver_cancellation_alert',
    ]);
    expect(state.outbox[1]?.payload).toMatchObject({
      affectedBookingsCount: 1,
      totalReleasedPaise: 10_000,
      strikeCount: 3,
      escalateForSuspension: true,
    });

    // Duplicate retry: NO second strike, NO second release, NO duplicate alert!
    const replay = await service.cancelBooking({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      reason: 'Car breakdown',
    });
    expect(replay.replayed).toBe(true);
    expect(state.strikes).toBe(3);
    expect(releaseHold).toHaveBeenCalledTimes(1);
    expect(state.outbox).toHaveLength(2);
  });

  it('ride-level cancellation refunds all passengers and adds exactly ONE strike (no double-strike on retry)', async () => {
    const rideId = new Types.ObjectId();
    const driverId = new Types.ObjectId();
    const b1 = makeBooking({ rideId, driverId });
    const b2 = makeBooking({ rideId, driverId });
    const { store, state } = createStore([b1, b2], 0);
    const releaseReservation = jest.fn(() => Promise.resolve({} as never));
    const releaseHold = jest.fn(() => Promise.resolve({} as never));

    const service = createDriverCancellationService({
      capacity: { releaseReservation },
      walletHolds: { releaseHold },
      store,
    });

    const summary = await service.cancelRideBookings({
      driverId: driverId.toHexString(),
      rideId: rideId.toHexString(),
      reason: 'Medical emergency',
    });
    expect(summary).toMatchObject({
      cancelledBookingIds: [b1._id.toHexString(), b2._id.toHexString()],
      totalReleasedPaise: 20_000,
      strikeAdded: true,
      strikeCount: 1,
      escalateForSuspension: false,
    });
    expect(releaseReservation).toHaveBeenCalledTimes(2);
    expect(releaseHold).toHaveBeenCalledTimes(2);
    expect(
      state.outbox.filter((o) => o.eventType === 'admin.driver_cancellation_alert'),
    ).toHaveLength(1);

    // Retry adds ZERO strikes.
    const retry = await service.cancelRideBookings({
      driverId: driverId.toHexString(),
      rideId: rideId.toHexString(),
      reason: 'Medical emergency',
    });
    expect(retry.strikeAdded).toBe(false);
    expect(state.strikes).toBe(1);
  });

  it('rolls back booking, strike, and alerts if outbox write fails', async () => {
    const booking = makeBooking();
    const { store, state } = createStore([booking], 0);
    const service = createDriverCancellationService({
      capacity: { releaseReservation: jest.fn(() => Promise.resolve({} as never)) },
      walletHolds: { releaseHold: jest.fn(() => Promise.resolve({} as never)) },
      store: {
        ...store,
        insertOutboxEventIdempotent: () => Promise.reject(new Error('outbox down')),
      },
    });

    await expect(
      service.cancelBooking({
        driverId: booking.driverId.toHexString(),
        bookingId: booking._id.toHexString(),
        reason: 'Emergency',
      }),
    ).rejects.toThrow('outbox down');
    expect(state.bookings[0]?.status).toBe('confirmed');
    expect(state.strikes).toBe(0);
    expect(state.outbox).toHaveLength(0);
  });
});
