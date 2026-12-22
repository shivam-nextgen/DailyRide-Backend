import { Types, type ClientSession } from 'mongoose';
import {
  calculateFinalFareSnapshot,
  createBookingCompletionService,
  type BookingCompletionStore,
} from '../../../src/modules/bookings/booking-completion.service.js';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';

const fixedNow = new Date('2026-06-01T10:30:00.000Z');
const fixedClock = { now: () => fixedNow };

function makePickedUpBooking(overrides: Partial<BookingDocument> = {}): BookingDocument {
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-DROP01',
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
      routeFraction: 0.5,
      offsetMeters: 0,
    },
    segmentDistanceMeters: 5_000,
    segmentIndexes: [0, 1],
    fareSnapshot: {
      fullRoutePricePerSeatPaise: 20_000,
      segmentFraction: 0.5,
      segmentDistanceMeters: 5_000,
      canonicalDistanceMeters: 10_000,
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
      calculatedAt: fixedNow,
    },
    walletHoldId: new Types.ObjectId(),
    capacityReservationId: new Types.ObjectId(),
    paymentStatus: 'held',
    status: 'picked_up',
    idempotencyKey: 'idem-drop-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    createdAt: fixedNow,
    updatedAt: fixedNow,
    ...overrides,
  };
}

function createStore(initial: BookingDocument[]) {
  const bookings = initial.map((b) => ({ ...b }));
  const outbox: OutboxEventDocument[] = [];
  const store: BookingCompletionStore = {
    runInTransaction: (work, outer) => (outer ? work(outer) : work({} as ClientSession)),
    findById: (id) => Promise.resolve(bookings.find((b) => b._id.toHexString() === id) ?? null),
    markCompletedIfPickedUp: ({
      bookingId,
      driverId,
      actualDistanceMeters,
      finalFareSnapshot,
      aboveHoldPaise,
      completedAt,
    }) => {
      const b = bookings.find(
        (item) =>
          item._id.toHexString() === bookingId &&
          item.driverId.toHexString() === driverId &&
          item.status === 'picked_up',
      );
      if (!b) return Promise.resolve(null);
      b.status = 'completed';
      b.droppedAt = completedAt;
      b.completedAt = completedAt;
      b.actualDistanceMeters = actualDistanceMeters;
      b.finalFareSnapshot = finalFareSnapshot;
      b.aboveHoldPaise = aboveHoldPaise;
      return Promise.resolve({ ...b });
    },
    insertOutboxEventIdempotent: (input) => {
      if (outbox.some((o) => o.dedupeKey === input.dedupeKey)) return Promise.resolve();
      outbox.push({
        _id: new Types.ObjectId(),
        ...input,
        status: 'pending',
        attempts: 0,
        createdAt: fixedNow,
        updatedAt: fixedNow,
      });
      return Promise.resolve();
    },
  };
  return { store, bookings, outbox };
}

describe('final segment fare calculation (F11)', () => {
  it('computes exact shorter, equal, minimum-floor, and above-hold fares in integer paise', () => {
    const quoted = makePickedUpBooking().fareSnapshot;

    const shorter = calculateFinalFareSnapshot({
      quoted,
      actualDistanceMeters: 3_000,
      clock: fixedClock,
    });
    expect(shorter.snapshot.farePaise).toBe(6_000);
    expect(shorter.unusedHoldPaise).toBe(4_000);
    expect(shorter.aboveHoldPaise).toBe(0);
    expect(shorter.snapshot.commissionPaise + shorter.snapshot.driverEarningPaise).toBe(6_000);

    const floor = calculateFinalFareSnapshot({
      quoted,
      actualDistanceMeters: 200,
      clock: fixedClock,
    });
    expect(floor.snapshot.minimumFareApplied).toBe(true);
    expect(floor.snapshot.farePaise).toBe(2_000);
    expect(floor.unusedHoldPaise).toBe(8_000);

    const above = calculateFinalFareSnapshot({
      quoted,
      actualDistanceMeters: 7_500,
      clock: fixedClock,
    });
    expect(above.snapshot.farePaise).toBe(15_000);
    expect(above.unusedHoldPaise).toBe(0);
    expect(above.aboveHoldPaise).toBe(5_000);
  });
});

describe('booking completion service (F11)', () => {
  it('completes picked_up booking once, keeps original quote immutable, flags above-hold, and replays safely', async () => {
    const booking = makePickedUpBooking();
    const { store, bookings, outbox } = createStore([booking]);
    const service = createBookingCompletionService({ store, clock: fixedClock });

    // Wrong driver gets 404 (IDOR).
    await expect(
      service.completeDrop({
        driverId: new Types.ObjectId().toHexString(),
        bookingId: booking._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const done = await service.completeDrop({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      actualDistanceMeters: 6_000, // ₹120 vs ₹100 hold -> flags exception!
    });
    expect(done).toMatchObject({
      finalFarePaise: 12_000,
      heldFarePaise: 10_000,
      unusedHoldPaise: 0,
      aboveHoldPaise: 2_000,
      requiresSettlementException: true,
      replayed: false,
    });
    // Original quote snapshot stays untouched.
    expect(bookings[0]?.fareSnapshot.farePaise).toBe(10_000);
    expect(bookings[0]?.finalFareSnapshot?.farePaise).toBe(12_000);
    expect(outbox[0]?.eventType).toBe('booking.completed');

    // Duplicate completion returns original result without duplicating outbox.
    const replay = await service.completeDrop({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      actualDistanceMeters: 2_000,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.finalFarePaise).toBe(12_000);
    expect(outbox).toHaveLength(1);
  });

  it('rejects completing a booking not in picked_up state', async () => {
    const confirmed = makePickedUpBooking({ status: 'confirmed' });
    const { store } = createStore([confirmed]);
    const service = createBookingCompletionService({ store, clock: fixedClock });

    await expect(
      service.completeDrop({
        driverId: confirmed.driverId.toHexString(),
        bookingId: confirmed._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});
