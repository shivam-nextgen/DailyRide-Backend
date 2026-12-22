import { jest } from '@jest/globals';
import { Types, type ClientSession } from 'mongoose';
import {
  createBookingApprovalService,
  type BookingApprovalStore,
} from '../../../src/modules/bookings/booking-approval.service.js';
import {
  canTransitionBookingStatus,
  isTerminalBookingStatus,
} from '../../../src/modules/bookings/booking-status.js';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';

interface State {
  bookings: BookingDocument[];
  outbox: OutboxEventDocument[];
}

function makePendingBooking(overrides: Partial<BookingDocument> = {}): BookingDocument {
  const now = new Date('2026-06-01T08:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-ABCDEF1234',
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
    status: 'awaiting_driver',
    idempotencyKey: 'idem-approval-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    expiresAt: new Date('2026-06-01T08:15:00.000Z'),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createInMemoryApprovalStore(initial: BookingDocument[]) {
  const state: State = { bookings: initial.map((b) => ({ ...b })), outbox: [] };
  const sessions = new WeakMap<object, State>();
  const active = (s?: ClientSession): State => (s && sessions.has(s) ? sessions.get(s)! : state);

  const store: BookingApprovalStore = {
    async runInTransaction(work, outer) {
      if (outer) return work(outer);
      const fake = {} as ClientSession;
      const working: State = {
        bookings: state.bookings.map((b) => ({ ...b })),
        outbox: state.outbox.map((o) => ({ ...o })),
      };
      sessions.set(fake, working);
      try {
        const result = await work(fake);
        state.bookings = working.bookings;
        state.outbox = working.outbox;
        return result;
      } finally {
        sessions.delete(fake);
      }
    },
    listPendingForDriver: ({ driverId, now, page }) => {
      const docs = state.bookings.filter(
        (b) =>
          b.driverId.toHexString() === driverId &&
          b.status === 'awaiting_driver' &&
          b.expiresAt &&
          b.expiresAt.getTime() > now.getTime(),
      );
      const start = (page.page - 1) * page.limit;
      return Promise.resolve({ docs: docs.slice(start, start + page.limit), total: docs.length });
    },
    findById: (id, s) =>
      Promise.resolve(active(s).bookings.find((b) => b._id.toHexString() === id) ?? null),
    findExpiredPending: (now, limit) =>
      Promise.resolve(
        state.bookings
          .filter(
            (b) =>
              (b.status === 'pending' || b.status === 'awaiting_driver') &&
              b.expiresAt &&
              b.expiresAt.getTime() <= now.getTime(),
          )
          .slice(0, limit),
      ),
    transitionIfStatus: ({
      bookingId,
      driverId,
      fromStatuses,
      toStatus,
      requireNotExpiredAt,
      requireExpiredAt,
      set,
      session,
    }) => {
      const b = active(session).bookings.find((item) => {
        if (item._id.toHexString() !== bookingId) return false;
        if (driverId && item.driverId.toHexString() !== driverId) return false;
        if (!fromStatuses.includes(item.status)) return false;
        if (requireNotExpiredAt && (!item.expiresAt || item.expiresAt <= requireNotExpiredAt)) {
          return false;
        }
        if (requireExpiredAt && (!item.expiresAt || item.expiresAt > requireExpiredAt)) {
          return false;
        }
        return true;
      });
      if (!b) return Promise.resolve(null);
      Object.assign(b, set, { status: toStatus });
      return Promise.resolve({ ...b });
    },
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

describe('booking status state machine (F07)', () => {
  it('enforces valid lifecycle transitions and terminal states', () => {
    expect(canTransitionBookingStatus('awaiting_driver', 'confirmed')).toBe(true);
    expect(canTransitionBookingStatus('awaiting_driver', 'rejected')).toBe(true);
    expect(canTransitionBookingStatus('awaiting_driver', 'expired')).toBe(true);
    expect(canTransitionBookingStatus('confirmed', 'rejected')).toBe(false);
    expect(canTransitionBookingStatus('rejected', 'confirmed')).toBe(false);
    expect(isTerminalBookingStatus('rejected')).toBe(true);
    expect(isTerminalBookingStatus('expired')).toBe(true);
    expect(isTerminalBookingStatus('confirmed')).toBe(false);
  });
});

describe('booking approval, rejection, expiry & outbox notifications (F07)', () => {
  it('accepts pending booking, confirms capacity, emits outbox event, and replays idempotently', async () => {
    let now = new Date('2026-06-01T08:05:00.000Z');
    const booking = makePendingBooking();
    const { store, state } = createInMemoryApprovalStore([booking]);
    const confirmReservation = jest.fn(() =>
      Promise.resolve({ reservation: {} as never, confirmed: true, alreadyConfirmed: false }),
    );
    const releaseReservation = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        released: true,
        alreadyReleased: false,
        reservation: null,
      }),
    );
    const releaseHold = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        releasedAmountPaise: 10_000,
        remainingHeldPaise: 0,
        hold: null,
        wallet: null,
        replayed: false,
      }),
    );

    const service = createBookingApprovalService({
      capacity: { confirmReservation, releaseReservation },
      walletHolds: { releaseHold },
      store,
      clock: { now: () => now },
    });

    // Wrong driver gets 404 (IDOR protection).
    await expect(
      service.acceptBooking(new Types.ObjectId().toHexString(), booking._id.toHexString()),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const accepted = await service.acceptBooking(
      booking.driverId.toHexString(),
      booking._id.toHexString(),
    );
    expect(accepted.replayed).toBe(false);
    expect(accepted.booking.status).toBe('confirmed');
    expect(confirmReservation).toHaveBeenCalledTimes(1);
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]?.eventType).toBe('booking.confirmed');

    // Replay is idempotent.
    const replay = await service.acceptBooking(
      booking.driverId.toHexString(),
      booking._id.toHexString(),
    );
    expect(replay.replayed).toBe(true);
    expect(confirmReservation).toHaveBeenCalledTimes(1);

    // Expiry job running later skips the confirmed booking.
    now = new Date('2026-06-01T08:30:00.000Z');
    const expiry = await service.expirePendingBookings();
    expect(expiry.expiredBookingIds).toEqual([]);
    expect(releaseHold).not.toHaveBeenCalled();

    // Cannot reject an already-confirmed booking.
    await expect(
      service.rejectBooking(booking.driverId.toHexString(), booking._id.toHexString(), 'full'),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('rejects pending booking, releases held capacity and wallet hold, and emits booking.rejected', async () => {
    const booking = makePendingBooking();
    const { store, state } = createInMemoryApprovalStore([booking]);
    const confirmReservation = jest.fn(() => Promise.resolve({} as never));
    const releaseReservation = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        released: true,
        alreadyReleased: false,
        reservation: null,
      }),
    );
    const releaseHold = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        releasedAmountPaise: 10_000,
        remainingHeldPaise: 0,
        hold: null,
        wallet: null,
        replayed: false,
      }),
    );

    const service = createBookingApprovalService({
      capacity: { confirmReservation, releaseReservation },
      walletHolds: { releaseHold },
      store,
      clock: { now: () => new Date('2026-06-01T08:05:00.000Z') },
    });

    const rejected = await service.rejectBooking(
      booking.driverId.toHexString(),
      booking._id.toHexString(),
      'Seat unavailable',
    );
    expect(rejected.booking.status).toBe('rejected');
    expect(rejected.booking.paymentStatus).toBe('not_due');
    expect(releaseReservation).toHaveBeenCalledWith(
      expect.objectContaining({ allowedStatuses: ['held'] }),
    );
    expect(releaseHold).toHaveBeenCalledTimes(1);
    expect(state.outbox[0]?.eventType).toBe('booking.rejected');

    const replay = await service.rejectBooking(
      booking.driverId.toHexString(),
      booking._id.toHexString(),
    );
    expect(replay.replayed).toBe(true);
    expect(releaseHold).toHaveBeenCalledTimes(1);
  });

  it('expires timed-out requests, emits booking.expired, and blocks late driver acceptance', async () => {
    const booking = makePendingBooking({
      expiresAt: new Date('2026-06-01T08:15:00.000Z'),
    });
    const { store, state } = createInMemoryApprovalStore([booking]);
    const releaseReservation = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        released: true,
        alreadyReleased: false,
        reservation: null,
      }),
    );
    const releaseHold = jest.fn(() =>
      Promise.resolve({
        outcome: 'released' as const,
        releasedAmountPaise: 10_000,
        remainingHeldPaise: 0,
        hold: null,
        wallet: null,
        replayed: false,
      }),
    );

    const service = createBookingApprovalService({
      capacity: {
        confirmReservation: jest.fn(() => Promise.resolve({} as never)),
        releaseReservation,
      },
      walletHolds: { releaseHold },
      store,
      clock: { now: () => new Date('2026-06-01T08:20:00.000Z') },
    });

    // Late acceptance before expiry job runs must still be rejected.
    await expect(
      service.acceptBooking(booking.driverId.toHexString(), booking._id.toHexString()),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    const summary = await service.expirePendingBookings();
    expect(summary.expiredBookingIds).toEqual([booking._id.toHexString()]);
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    expect(releaseHold).toHaveBeenCalledWith(expect.objectContaining({ allowExpiredOnly: true }));
    expect(state.bookings[0]?.status).toBe('expired');
    expect(state.outbox[0]?.eventType).toBe('booking.expired');
  });

  it('rolls back booking transition if outbox event write fails', async () => {
    const booking = makePendingBooking();
    const { store, state } = createInMemoryApprovalStore([booking]);
    const service = createBookingApprovalService({
      capacity: {
        confirmReservation: jest.fn(() => Promise.resolve({} as never)),
        releaseReservation: jest.fn(() => Promise.resolve({} as never)),
      },
      walletHolds: { releaseHold: jest.fn(() => Promise.resolve({} as never)) },
      store: {
        ...store,
        insertOutboxEventIdempotent: () => Promise.reject(new Error('outbox failed')),
      },
      clock: { now: () => new Date('2026-06-01T08:05:00.000Z') },
    });

    await expect(
      service.acceptBooking(booking.driverId.toHexString(), booking._id.toHexString()),
    ).rejects.toThrow('outbox failed');
    expect(state.bookings[0]?.status).toBe('awaiting_driver');
    expect(state.outbox).toHaveLength(0);
  });
});
