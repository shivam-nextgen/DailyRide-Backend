import { Types, type ClientSession } from 'mongoose';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import {
  createPickupVerificationService,
  hashPickupOtp,
  PICKUP_OTP_MAX_ATTEMPTS,
  verifyPickupOtpHash,
  type PickupVerificationStore,
} from '../../../src/modules/bookings/pickup-verification.service.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';

const SECRET = 'test-pickup-otp-secret-value-at-least-32-chars';

function makeConfirmedBooking(overrides: Partial<BookingDocument> = {}): BookingDocument {
  const now = new Date('2026-06-01T08:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-PICKUP01',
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
    idempotencyKey: 'idem-pickup-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createStore(initial: BookingDocument[]) {
  const bookings = initial.map((b) => ({ ...b }));
  const outbox: OutboxEventDocument[] = [];
  const store: PickupVerificationStore = {
    runInTransaction: (work, outer) => (outer ? work(outer) : work({} as ClientSession)),
    findById: (id) => Promise.resolve(bookings.find((b) => b._id.toHexString() === id) ?? null),
    saveOtpHash: ({ bookingId, passengerId, otpHash, issuedAt }) => {
      const b = bookings.find(
        (item) =>
          item._id.toHexString() === bookingId &&
          item.passengerId.toHexString() === passengerId &&
          item.status === 'confirmed',
      );
      if (!b) return Promise.resolve(null);
      b.rideOtpHash = otpHash;
      b.rideOtpAttempts = 0;
      b.rideOtpIssuedAt = issuedAt;
      return Promise.resolve({ ...b });
    },
    recordFailedAttempt: ({ bookingId, driverId, maxAttempts }) => {
      const b = bookings.find(
        (item) =>
          item._id.toHexString() === bookingId &&
          item.driverId.toHexString() === driverId &&
          item.status === 'confirmed' &&
          item.rideOtpAttempts < maxAttempts,
      );
      if (!b) return Promise.resolve(null);
      b.rideOtpAttempts += 1;
      return Promise.resolve(b.rideOtpAttempts);
    },
    markPickedUpIfOtpMatches: ({ bookingId, driverId, expectedOtpHash, maxAttempts, pickedAt }) => {
      const b = bookings.find(
        (item) =>
          item._id.toHexString() === bookingId &&
          item.driverId.toHexString() === driverId &&
          item.status === 'confirmed' &&
          item.rideOtpHash === expectedOtpHash &&
          item.rideOtpAttempts < maxAttempts,
      );
      if (!b) return Promise.resolve(null);
      b.status = 'picked_up';
      b.pickedAt = pickedAt;
      b.rideOtpVerifiedAt = pickedAt;
      delete b.rideOtpHash;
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

describe('pickup OTP binding & verification (F10)', () => {
  it('binds OTP HMAC strictly to bookingId and passengerId', () => {
    const hashA = hashPickupOtp('bookingA', 'user1', '123456', SECRET);
    const hashB = hashPickupOtp('bookingB', 'user1', '123456', SECRET);
    const hashC = hashPickupOtp('bookingA', 'user2', '123456', SECRET);

    expect(hashA).not.toBe(hashB);
    expect(hashA).not.toBe(hashC);
    expect(verifyPickupOtpHash('bookingA', 'user1', '123456', hashA, SECRET)).toBe(true);
    expect(verifyPickupOtpHash('bookingB', 'user1', '123456', hashA, SECRET)).toBe(false);
    expect(verifyPickupOtpHash('bookingA', 'user1', '12345', hashA, SECRET)).toBe(false);
  });

  it('issues OTP with cooldown, verifies once, removes hash, and replays picked_up cleanly', async () => {
    let now = new Date('2026-06-01T09:00:00.000Z');
    const booking = makeConfirmedBooking();
    const { store, bookings, outbox } = createStore([booking]);
    const service = createPickupVerificationService({
      otpHashSecret: SECRET,
      store,
      clock: { now: () => now },
      generateOtp: () => '482910',
    });

    // Wrong passenger gets 404 (IDOR).
    await expect(
      service.issueOtp({
        passengerId: new Types.ObjectId().toHexString(),
        bookingId: booking._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    const issued = await service.issueOtp({
      passengerId: booking.passengerId.toHexString(),
      bookingId: booking._id.toHexString(),
    });
    expect(issued.otp).toBe('482910');
    expect(bookings[0]?.rideOtpHash).not.toBe('482910');

    // Cooldown prevents rapid OTP rotation to reset brute-force attempts.
    await expect(
      service.issueOtp({
        passengerId: booking.passengerId.toHexString(),
        bookingId: booking._id.toHexString(),
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });

    // Wrong driver gets 404 (IDOR).
    await expect(
      service.verifyOtp({
        driverId: new Types.ObjectId().toHexString(),
        bookingId: booking._id.toHexString(),
        otp: '482910',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    now = new Date('2026-06-01T09:02:00.000Z');
    const verified = await service.verifyOtp({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      otp: '482910',
    });
    expect(verified.replayed).toBe(false);
    expect(verified.booking.status).toBe('picked_up');
    expect(bookings[0]?.rideOtpHash).toBeUndefined();
    expect(outbox[0]?.eventType).toBe('booking.picked_up');

    const replay = await service.verifyOtp({
      driverId: booking.driverId.toHexString(),
      bookingId: booking._id.toHexString(),
      otp: '000000',
    });
    expect(replay.replayed).toBe(true);
  });

  it('enforces max 5 attempts and blocks even the correct OTP after lockout', async () => {
    const booking = makeConfirmedBooking();
    const { store, bookings } = createStore([booking]);
    const service = createPickupVerificationService({
      otpHashSecret: SECRET,
      store,
      generateOtp: () => '654321',
    });

    await service.issueOtp({
      passengerId: booking.passengerId.toHexString(),
      bookingId: booking._id.toHexString(),
    });

    for (let i = 0; i < PICKUP_OTP_MAX_ATTEMPTS - 1; i += 1) {
      await expect(
        service.verifyOtp({
          driverId: booking.driverId.toHexString(),
          bookingId: booking._id.toHexString(),
          otp: '111111',
        }),
      ).rejects.toMatchObject({ code: 'OTP_INVALID', statusCode: 400 });
    }

    // 5th wrong attempt triggers OTP_LIMIT (429).
    await expect(
      service.verifyOtp({
        driverId: booking.driverId.toHexString(),
        bookingId: booking._id.toHexString(),
        otp: '111111',
      }),
    ).rejects.toMatchObject({ code: 'OTP_LIMIT', statusCode: 429 });

    // Even the real OTP is now rejected!
    await expect(
      service.verifyOtp({
        driverId: booking.driverId.toHexString(),
        bookingId: booking._id.toHexString(),
        otp: '654321',
      }),
    ).rejects.toMatchObject({ code: 'OTP_LIMIT', statusCode: 429 });
    expect(bookings[0]?.status).toBe('confirmed');
  });
});
