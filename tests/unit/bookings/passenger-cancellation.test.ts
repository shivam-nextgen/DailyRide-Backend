import { jest } from '@jest/globals';
import { Types, type ClientSession } from 'mongoose';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import { calculatePassengerCancellation } from '../../../src/modules/bookings/cancellation-policy.js';
import {
  createPassengerCancellationService,
  type PassengerCancellationStore,
} from '../../../src/modules/bookings/passenger-cancellation.service.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';

function makeBooking(overrides: Partial<BookingDocument> = {}): BookingDocument {
  const now = new Date('2026-06-01T08:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-CANCEL001',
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
    idempotencyKey: 'idem-cancel-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeStore(booking: BookingDocument, departureAt: Date) {
  const bookings = [{ ...booking }];
  const outbox: OutboxEventDocument[] = [];
  const ride = { _id: booking.rideId, departureAt } as RideDocument;

  const store: PassengerCancellationStore = {
    runInTransaction: (work, outer) => (outer ? work(outer) : work({} as ClientSession)),
    findBookingById: (id) =>
      Promise.resolve(bookings.find((b) => b._id.toHexString() === id) ?? null),
    findRideById: (id) => Promise.resolve(ride._id.toHexString() === id ? ride : null),
    cancelIfCancellable: ({
      bookingId,
      passengerId,
      reason,
      cancellationFeePaise,
      refundPaise,
      paymentStatus,
    }) => {
      const b = bookings.find(
        (item) =>
          item._id.toHexString() === bookingId && item.passengerId.toHexString() === passengerId,
      );
      if (!b) return Promise.resolve(null);
      Object.assign(b, {
        status: 'cancelled_by_passenger',
        cancelledBy: 'passenger',
        cancellationFeePaise,
        refundPaise,
        paymentStatus,
        ...(reason ? { cancelReason: reason } : {}),
      });
      return Promise.resolve({ ...b });
    },
    insertOutboxEventIdempotent: (input) => {
      outbox.push({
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

  return { store, bookings, outbox };
}

describe('passenger cancellation policy boundaries (F08)', () => {
  const departureAt = new Date('2026-06-01T10:00:00.000Z');

  it('evaluates exact boundary windows in integer paise with zero drift', () => {
    // Pending/awaiting_driver is always free even 1 minute before departure.
    expect(
      calculatePassengerCancellation({
        status: 'awaiting_driver',
        departureAt,
        now: new Date('2026-06-01T09:59:00.000Z'),
        heldFarePaise: 10_000,
      }),
    ).toMatchObject({ tier: 'pending_free', cancellationFeePaise: 0, refundPaise: 10_000 });

    // Exactly 60 minutes before -> free.
    expect(
      calculatePassengerCancellation({
        status: 'confirmed',
        departureAt,
        now: new Date('2026-06-01T09:00:00.000Z'),
        heldFarePaise: 10_000,
      }),
    ).toMatchObject({ tier: 'early_free', cancellationFeePaise: 0, refundPaise: 10_000 });

    // 59m59s before -> 10% mid-window fee.
    const mid = calculatePassengerCancellation({
      status: 'confirmed',
      departureAt,
      now: new Date('2026-06-01T09:00:01.000Z'),
      heldFarePaise: 10_005,
    });
    expect(mid.tier).toBe('mid_window');
    expect(mid.cancellationFeePaise + mid.refundPaise).toBe(10_005);

    // Exactly 15 minutes before -> still mid-window (10%).
    expect(
      calculatePassengerCancellation({
        status: 'confirmed',
        departureAt,
        now: new Date('2026-06-01T09:45:00.000Z'),
        heldFarePaise: 10_000,
      }),
    ).toMatchObject({ tier: 'mid_window', cancellationFeePaise: 1_000, refundPaise: 9_000 });

    // 14m59s before -> 25% late-window fee.
    expect(
      calculatePassengerCancellation({
        status: 'confirmed',
        departureAt,
        now: new Date('2026-06-01T09:45:01.000Z'),
        heldFarePaise: 10_000,
      }),
    ).toMatchObject({ tier: 'late_window', cancellationFeePaise: 2_500, refundPaise: 7_500 });
  });
});

describe('passenger cancellation service (F08)', () => {
  it('applies mid-window fee via settleHold, releases seats, emits outbox, and replays idempotently', async () => {
    const departureAt = new Date('2026-06-01T10:00:00.000Z');
    const booking = makeBooking();
    const { store, outbox } = makeStore(booking, departureAt);
    const releaseReservation = jest.fn(() => Promise.resolve({} as never));
    const releaseHold = jest.fn(() => Promise.resolve({} as never));
    const settleHold = jest.fn(() => Promise.resolve({} as never));

    const service = createPassengerCancellationService({
      capacity: { releaseReservation },
      walletHolds: { releaseHold, settleHold },
      store,
      clock: { now: () => new Date('2026-06-01T09:30:00.000Z') }, // 30m before -> 10%
    });

    const result = await service.cancel({
      passengerId: booking.passengerId.toHexString(),
      bookingId: booking._id.toHexString(),
      reason: 'Change of plans',
    });
    expect(result).toMatchObject({
      tier: 'mid_window',
      cancellationFeePaise: 1_000,
      refundPaise: 9_000,
      replayed: false,
    });
    expect(releaseReservation).toHaveBeenCalledTimes(1);
    expect(settleHold).toHaveBeenCalledWith(
      expect.objectContaining({ settleAmountPaise: 1_000, releaseRemainder: true }),
    );
    expect(releaseHold).not.toHaveBeenCalled();
    expect(outbox[0]?.eventType).toBe('booking.cancelled_by_passenger');

    const replay = await service.cancel({
      passengerId: booking.passengerId.toHexString(),
      bookingId: booking._id.toHexString(),
    });
    expect(replay.replayed).toBe(true);
    expect(settleHold).toHaveBeenCalledTimes(1);
  });

  it('releases 100% hold on free cancellation and rejects IDOR or picked_up booking', async () => {
    const departureAt = new Date('2026-06-01T10:00:00.000Z');
    const booking = makeBooking();
    const { store } = makeStore(booking, departureAt);
    const releaseHold = jest.fn(() => Promise.resolve({} as never));
    const settleHold = jest.fn(() => Promise.resolve({} as never));
    const service = createPassengerCancellationService({
      capacity: { releaseReservation: jest.fn(() => Promise.resolve({} as never)) },
      walletHolds: { releaseHold, settleHold },
      store,
      clock: { now: () => new Date('2026-06-01T08:00:00.000Z') }, // 2h before -> free
    });

    await expect(
      service.cancel({
        passengerId: new Types.ObjectId().toHexString(),
        bookingId: booking._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const free = await service.cancel({
      passengerId: booking.passengerId.toHexString(),
      bookingId: booking._id.toHexString(),
    });
    expect(free).toMatchObject({
      tier: 'early_free',
      cancellationFeePaise: 0,
      refundPaise: 10_000,
    });
    expect(releaseHold).toHaveBeenCalledTimes(1);
    expect(settleHold).not.toHaveBeenCalled();

    const picked = makeBooking({ status: 'picked_up' });
    const pickedStore = makeStore(picked, departureAt);
    const pickedService = createPassengerCancellationService({
      capacity: { releaseReservation: jest.fn(() => Promise.resolve({} as never)) },
      walletHolds: { releaseHold, settleHold },
      store: pickedStore.store,
      clock: { now: () => new Date('2026-06-01T08:00:00.000Z') },
    });
    await expect(
      pickedService.cancel({
        passengerId: picked.passengerId.toHexString(),
        bookingId: picked._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_CANCELLABLE', statusCode: 409 });
  });
});
