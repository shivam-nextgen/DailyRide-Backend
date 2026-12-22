import { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../../src/errors/app-error.js';
import type { BookingQuoteDocument } from '../../../src/modules/bookings/booking-quote.model.js';
import {
  createBookingQuoteService,
  type BookingQuoteStore,
} from '../../../src/modules/bookings/booking-quote.service.js';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import {
  createBookingService,
  type BookingStore,
} from '../../../src/modules/bookings/booking.service.js';
import type {
  CapacityReservationDocument,
  RideCapacitySegmentDocument,
} from '../../../src/modules/capacity/capacity.model.js';
import {
  createCapacityService,
  type CapacityStore,
} from '../../../src/modules/capacity/capacity.service.js';
import type { RideDocument } from '../../../src/modules/rides/ride.model.js';
import { computeLedgerDelta } from '../../../src/modules/wallet/ledger.js';
import type { WalletHoldDocument } from '../../../src/modules/wallet/wallet-hold.model.js';
import {
  createWalletHoldService,
  type WalletHoldStore,
} from '../../../src/modules/wallet/wallet-hold.service.js';
import type {
  WalletDocument,
  WalletTransactionDocument,
} from '../../../src/modules/wallet/wallet.model.js';
import {
  createWalletService,
  type WalletLedgerStore,
} from '../../../src/modules/wallet/wallet.service.js';
import { paise } from '../../../src/utils/money.js';

interface World {
  rides: RideDocument[];
  quotes: BookingQuoteDocument[];
  bookings: BookingDocument[];
  segments: RideCapacitySegmentDocument[];
  reservations: CapacityReservationDocument[];
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
  holds: WalletHoldDocument[];
}

function cloneWorld(w: World): World {
  return {
    rides: w.rides.map((r) => ({ ...r, route: { ...r.route } })),
    quotes: w.quotes.map((q) => ({ ...q })),
    bookings: w.bookings.map((b) => ({ ...b })),
    segments: w.segments.map((s) => ({ ...s })),
    reservations: w.reservations.map((r) => ({ ...r, segmentIndexes: [...r.segmentIndexes] })),
    wallets: w.wallets.map((x) => ({ ...x })),
    txs: w.txs.map((t) => ({ ...t })),
    holds: w.holds.map((h) => ({ ...h })),
  };
}

function createWorld(initialRide: RideDocument) {
  const fixedNow = new Date('2026-06-01T08:00:00.000Z');
  const clock = { now: () => fixedNow };
  const world: World = {
    rides: [initialRide],
    quotes: [],
    bookings: [],
    segments: [],
    reservations: [],
    wallets: [],
    txs: [],
    holds: [],
  };
  const sessions = new WeakMap<object, World>();
  let txQueue = Promise.resolve();
  let tick = 0;

  const active = (session?: ClientSession): World =>
    session && sessions.has(session) ? sessions.get(session)! : world;
  const nextDate = () => {
    tick += 1;
    return new Date(fixedNow.getTime() + tick * 1_000);
  };

  async function runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    outer?: ClientSession,
  ): Promise<T> {
    if (outer) return work(outer);
    const run = txQueue.then(async () => {
      const fake = {} as ClientSession;
      const working = cloneWorld(world);
      sessions.set(fake, working);
      try {
        const result = await work(fake);
        Object.assign(world, working);
        return result;
      } finally {
        sessions.delete(fake);
      }
    });
    txQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const capacityStore: CapacityStore = {
    runInTransaction,
    listSegments: (rideId, s) =>
      Promise.resolve(
        active(s)
          .segments.filter((x) => x.rideId.toHexString() === rideId)
          .sort((a, b) => a.segmentIndex - b.segmentIndex)
          .map((x) => ({ ...x })),
      ),
    listSegmentsByRideIds: (rideIds, s) =>
      Promise.resolve(
        active(s)
          .segments.filter((x) => rideIds.includes(x.rideId.toHexString()))
          .map((x) => ({ ...x })),
      ),
    insertSegments: (rideId, bins, s) => {
      const now = nextDate();
      for (const bin of bins) {
        active(s).segments.push({
          _id: new Types.ObjectId(),
          rideId: new Types.ObjectId(rideId),
          ...bin,
          createdAt: now,
          updatedAt: now,
        });
      }
      return Promise.resolve();
    },
    decrementSegmentSeats: ({ rideId, segmentIndex, seats, session }) => {
      const seg = active(session).segments.find(
        (x) =>
          x.rideId.toHexString() === rideId &&
          x.segmentIndex === segmentIndex &&
          x.availableSeats >= seats,
      );
      if (!seg) return Promise.resolve(false);
      seg.occupiedSeats += seats;
      seg.availableSeats -= seats;
      return Promise.resolve(true);
    },
    incrementSegmentSeats: ({ rideId, segmentIndex, seats, session }) => {
      const seg = active(session).segments.find(
        (x) =>
          x.rideId.toHexString() === rideId &&
          x.segmentIndex === segmentIndex &&
          x.occupiedSeats >= seats,
      );
      if (!seg) return Promise.resolve(false);
      seg.occupiedSeats -= seats;
      seg.availableSeats += seats;
      return Promise.resolve(true);
    },
    findReservationByBookingId: (bookingId, s) => {
      const found = active(s).reservations.find((r) => r.bookingId.toHexString() === bookingId);
      return Promise.resolve(
        found ? { ...found, segmentIndexes: [...found.segmentIndexes] } : null,
      );
    },
    createReservation: (input, s) => {
      const now = nextDate();
      const doc: CapacityReservationDocument = {
        _id: new Types.ObjectId(),
        rideId: new Types.ObjectId(input.rideId),
        bookingId: new Types.ObjectId(input.bookingId),
        passengerId: new Types.ObjectId(input.passengerId),
        seats: input.seats,
        segmentIndexes: [...input.segmentIndexes],
        status: input.status,
        createdAt: now,
        updatedAt: now,
      };
      active(s).reservations.push(doc);
      return Promise.resolve({ ...doc });
    },
    transitionReservationStatus: ({ bookingId, fromStatuses, toStatus, releasedAt, session }) => {
      const found = active(session).reservations.find(
        (r) => r.bookingId.toHexString() === bookingId && fromStatuses.includes(r.status),
      );
      if (!found) return Promise.resolve(null);
      found.status = toStatus;
      if (releasedAt) found.releasedAt = releasedAt;
      return Promise.resolve({ ...found });
    },
  };

  const walletStore: WalletLedgerStore = {
    runInTransaction,
    findWalletByUserId: (userId, s) => {
      const found = active(s).wallets.find((w) => w.userId.toHexString() === userId);
      return Promise.resolve(found ? { ...found } : null);
    },
    createWallet: (input, s) => {
      const now = nextDate();
      const doc: WalletDocument = {
        _id: new Types.ObjectId(),
        userId: new Types.ObjectId(input.userId),
        ownerRole: input.ownerRole,
        currency: 'INR',
        availableBalancePaise: 0,
        heldBalancePaise: 0,
        lifetimeCreditPaise: 0,
        lifetimeDebitPaise: 0,
        status: 'active',
        createdAt: now,
        updatedAt: now,
      };
      active(s).wallets.push(doc);
      return Promise.resolve({ ...doc });
    },
    applyBalanceDelta: ({ walletId, type, amountPaise, allowedStatuses, session }) => {
      const w = active(session).wallets.find(
        (item) => item._id.toHexString() === walletId && allowedStatuses.includes(item.status),
      );
      if (!w) return Promise.resolve(null);
      try {
        const next = computeLedgerDelta(
          {
            availableBalancePaise: paise(w.availableBalancePaise),
            heldBalancePaise: paise(w.heldBalancePaise),
            lifetimeCreditPaise: paise(w.lifetimeCreditPaise),
            lifetimeDebitPaise: paise(w.lifetimeDebitPaise),
          },
          type,
          amountPaise,
        );
        Object.assign(w, next);
        return Promise.resolve({ ...w });
      } catch {
        return Promise.resolve(null);
      }
    },
    findTransactionByIdempotencyKey: (key, s) => {
      const found = active(s).txs.find((t) => t.idempotencyKey === key);
      return Promise.resolve(found ? { ...found } : null);
    },
    appendTransaction: (input, s) => {
      const doc: WalletTransactionDocument = {
        _id: new Types.ObjectId(),
        walletId: new Types.ObjectId(input.walletId),
        userId: new Types.ObjectId(input.userId),
        ownerRole: input.ownerRole,
        type: input.type,
        source: input.source,
        amountPaise: input.amountPaise,
        availableAfterPaise: input.availableAfterPaise,
        heldAfterPaise: input.heldAfterPaise,
        referenceType: input.referenceType,
        referenceId: new Types.ObjectId(input.referenceId),
        idempotencyKey: input.idempotencyKey,
        createdAt: nextDate(),
      };
      active(s).txs.push(doc);
      return Promise.resolve({ ...doc });
    },
    listTransactions: ({ userId, limit, session }) =>
      Promise.resolve(
        active(session)
          .txs.filter((t) => t.userId.toHexString() === userId)
          .slice(0, limit),
      ),
    listTransactionsForReconciliation: ({ walletId, maxEntries, session }) =>
      Promise.resolve(
        active(session)
          .txs.filter((t) => t.walletId.toHexString() === walletId)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, maxEntries),
      ),
  };

  const holdStore: WalletHoldStore = {
    runInTransaction,
    findByBookingId: (bookingId, s) => {
      const found = active(s).holds.find((h) => h.bookingId.toHexString() === bookingId);
      return Promise.resolve(found ? { ...found } : null);
    },
    findExpiredActive: () => Promise.resolve([]),
    createHold: (input, s) => {
      const now = nextDate();
      const doc: WalletHoldDocument = {
        _id: new Types.ObjectId(),
        walletId: new Types.ObjectId(input.walletId),
        passengerId: new Types.ObjectId(input.passengerId),
        bookingId: new Types.ObjectId(input.bookingId),
        estimatedFarePaise: input.estimatedFarePaise,
        releasedPaise: 0,
        status: 'active',
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        createdAt: now,
        updatedAt: now,
      };
      active(s).holds.push(doc);
      return Promise.resolve({ ...doc });
    },
    updateReleasedIfUnchanged: () => Promise.resolve(null),
    markSettledIfActive: () => Promise.resolve(null),
    markExceptionIfActive: () => Promise.resolve(null),
  };

  const quoteStore: BookingQuoteStore = {
    findRideById: (id) =>
      Promise.resolve(world.rides.find((r) => r._id.toHexString() === id) ?? null),
    createQuote: (doc) => {
      const saved: BookingQuoteDocument = {
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: nextDate(),
      };
      world.quotes.push(saved);
      return Promise.resolve(saved);
    },
    findOwnedQuoteById: (passengerId, quoteId) =>
      Promise.resolve(
        world.quotes.find(
          (q) => q._id.toHexString() === quoteId && q.passengerId.toHexString() === passengerId,
        ) ?? null,
      ),
  };

  const bookingStore: BookingStore = {
    runInTransaction,
    findByIdempotencyKey: (key, s) =>
      Promise.resolve(active(s).bookings.find((b) => b.idempotencyKey === key) ?? null),
    findRideById: (id, s) =>
      Promise.resolve(active(s).rides.find((r) => r._id.toHexString() === id) ?? null),
    createBooking: (doc, s) => {
      const now = nextDate();
      const saved: BookingDocument = { ...doc, createdAt: now, updatedAt: now };
      active(s).bookings.push(saved);
      return Promise.resolve(saved);
    },
    findOwnedById: (passengerId, bookingId) =>
      Promise.resolve(
        world.bookings.find(
          (b) => b._id.toHexString() === bookingId && b.passengerId.toHexString() === passengerId,
        ) ?? null,
      ),
    listByPassenger: ({ passengerId, status, page }) => {
      const filtered = world.bookings.filter(
        (b) => b.passengerId.toHexString() === passengerId && (!status || b.status === status),
      );
      const start = (page.page - 1) * page.limit;
      return Promise.resolve({
        docs: filtered.slice(start, start + page.limit),
        total: filtered.length,
      });
    },
  };

  const capacity = createCapacityService({ store: capacityStore, clock });
  const wallet = createWalletService({ store: walletStore });
  const walletHolds = createWalletHoldService({ wallet, store: holdStore, clock });
  const quotes = createBookingQuoteService({ capacity, wallet, store: quoteStore, clock });
  const bookings = createBookingService({
    quotes,
    capacity,
    walletHolds,
    store: bookingStore,
    clock,
  });

  return { world, clock, capacity, wallet, walletHolds, quotes, bookings, bookingStore };
}

function makeRide(overrides: Partial<RideDocument> = {}): RideDocument {
  const departureAt = new Date('2026-06-01T10:00:00.000Z');
  return {
    _id: new Types.ObjectId(),
    driverId: new Types.ObjectId(),
    vehicleId: new Types.ObjectId(),
    cityId: new Types.ObjectId(),
    cityCode: 'SURAT',
    stateCode: 'GJ',
    countryCode: 'IN',
    serviceAreaId: new Types.ObjectId(),
    serviceAreaVersion: 1,
    vehicleTypeCode: 'CAR',
    origin: { address: 'Origin', location: { type: 'Point', coordinates: [72.83, 21.17] } },
    destination: { address: 'Dest', location: { type: 'Point', coordinates: [72.85, 21.17] } },
    waypoints: [],
    route: {
      encodedPolyline: 'fake',
      geometry: {
        type: 'LineString',
        coordinates: [
          [72.83, 21.17],
          [72.85, 21.17],
        ],
      },
      distanceMeters: 2_000,
      durationSeconds: 600,
      routeProvider: 'fake',
      routeVersion: 1,
    },
    departureAt,
    expectedEndAt: new Date(departureAt.getTime() + 600_000),
    totalPassengerSeats: 1,
    pricePerSeatFullRoutePaise: 10_000,
    pricingSnapshot: {
      cityConfigId: new Types.ObjectId(),
      cityConfigVersion: 1,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      minFarePaise: 2_000,
      commissionBasisPoints: 500,
    },
    bookingMode: 'instant',
    womenOnly: false,
    driverDetourLimitMeters: 500,
    rules: [],
    status: 'scheduled',
    createdAt: new Date('2026-06-01T08:00:00.000Z'),
    updatedAt: new Date('2026-06-01T08:00:00.000Z'),
    ...overrides,
  };
}

const newId = () => new Types.ObjectId().toHexString();

describe('booking orchestration — atomic transaction & rollbacks (F06)', () => {
  it('creates an instant booking atomically (confirmed reservation + active wallet hold) and replays idempotently', async () => {
    const ride = makeRide({ bookingMode: 'instant' });
    const ctx = createWorld(ride);
    const passengerId = newId();
    await ctx.capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 2,
      binSizeMeters: 500,
    });
    await ctx.wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 20_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:ok',
    });

    const quote = await ctx.quotes.createQuote({
      passengerId,
      rideId: ride._id.toHexString(),
      pickup: { address: 'Start', location: [72.83, 21.17] },
      drop: { address: 'Mid', location: [72.84, 21.17] },
      seats: 1,
    });

    const created = await ctx.bookings.createBooking({
      passengerId,
      quoteId: quote.id,
      idempotencyKey: 'book-idem-0001',
    });
    expect(created.replayed).toBe(false);
    expect(created.booking.status).toBe('confirmed');
    expect(created.booking.paymentStatus).toBe('held');
    expect(created.booking).not.toHaveProperty('rideOtpHash');
    expect(ctx.world.reservations[0]?.status).toBe('confirmed');
    expect(ctx.world.holds[0]?.status).toBe('active');
    expect((await ctx.wallet.reconcileWallet(passengerId)).balanced).toBe(true);

    // Replay returns identical booking without charging twice.
    const replay = await ctx.bookings.createBooking({
      passengerId,
      quoteId: quote.id,
      idempotencyKey: 'book-idem-0001',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.booking.id).toBe(created.booking.id);
    expect(ctx.world.bookings).toHaveLength(1);
    expect(ctx.world.holds).toHaveLength(1);
  });

  it('creates an approval-mode booking as awaiting_driver with held capacity and expiry', async () => {
    const ride = makeRide({ bookingMode: 'approval' });
    const ctx = createWorld(ride);
    const passengerId = newId();
    await ctx.capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });
    await ctx.wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 20_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:approval',
    });

    const quote = await ctx.quotes.createQuote({
      passengerId,
      rideId: ride._id.toHexString(),
      pickup: { address: 'Start', location: [72.83, 21.17] },
      drop: { address: 'End', location: [72.85, 21.17] },
      seats: 1,
    });
    const created = await ctx.bookings.createBooking({
      passengerId,
      quoteId: quote.id,
      idempotencyKey: 'book-approval-1',
    });
    expect(created.booking.status).toBe('awaiting_driver');
    expect(created.booking.expiresAt).not.toBeNull();
    expect(ctx.world.reservations[0]?.status).toBe('held');
  });

  it('rolls back segment capacity when wallet balance is insufficient', async () => {
    const ride = makeRide();
    const ctx = createWorld(ride);
    const passengerId = newId();
    await ctx.capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });
    await ctx.wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 1_000, // too low!
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:low',
    });

    const quote = await ctx.quotes.createQuote({
      passengerId,
      rideId: ride._id.toHexString(),
      pickup: { address: 'Start', location: [72.83, 21.17] },
      drop: { address: 'End', location: [72.85, 21.17] },
      seats: 1,
    });

    await expect(
      ctx.bookings.createBooking({
        passengerId,
        quoteId: quote.id,
        idempotencyKey: 'book-low-bal-1',
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_WALLET_BALANCE', statusCode: 409 });

    // Segment reservation MUST be completely rolled back!
    expect(ctx.world.reservations).toHaveLength(0);
    expect(ctx.world.segments.every((s) => s.availableSeats === 1 && s.occupiedSeats === 0)).toBe(
      true,
    );
    expect(ctx.world.holds).toHaveLength(0);
    expect(ctx.world.bookings).toHaveLength(0);
  });

  it('rolls back BOTH segment reservation and wallet hold when booking persistence fails', async () => {
    const ride = makeRide();
    const ctx = createWorld(ride);
    const passengerId = newId();
    await ctx.capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });
    await ctx.wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 20_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:fail-book',
    });

    const quote = await ctx.quotes.createQuote({
      passengerId,
      rideId: ride._id.toHexString(),
      pickup: { address: 'Start', location: [72.83, 21.17] },
      drop: { address: 'End', location: [72.85, 21.17] },
      seats: 1,
    });

    const failingBookings = createBookingService({
      quotes: ctx.quotes,
      capacity: ctx.capacity,
      walletHolds: ctx.walletHolds,
      store: {
        ...ctx.bookingStore,
        createBooking: () => Promise.reject(new Error('booking insert crashed')),
      },
      clock: ctx.clock,
    });

    await expect(
      failingBookings.createBooking({
        passengerId,
        quoteId: quote.id,
        idempotencyKey: 'book-crash-0001',
      }),
    ).rejects.toThrow('booking insert crashed');

    expect(ctx.world.reservations).toHaveLength(0);
    expect(ctx.world.segments.every((s) => s.availableSeats === 1 && s.occupiedSeats === 0)).toBe(
      true,
    );
    expect(ctx.world.holds).toHaveLength(0);
    const recon = await ctx.wallet.reconcileWallet(passengerId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(20_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
  });

  it('rejects stale routeVersion and prevents oversell under competing final-seat bookings', async () => {
    const ride = makeRide();
    const ctx = createWorld(ride);
    await ctx.capacity.initializeRideSegments({
      rideId: ride._id.toHexString(),
      distanceMeters: 2_000,
      capacity: 1,
      binSizeMeters: 500,
    });

    const passengers = [newId(), newId(), newId()];
    const quotes: string[] = [];
    for (const passengerId of passengers) {
      await ctx.wallet.recordLedgerEntry({
        userId: passengerId,
        ownerRole: 'passenger',
        type: 'credit',
        source: 'razorpay_topup',
        amountPaise: 20_000,
        referenceType: 'payment',
        referenceId: newId(),
        idempotencyKey: `topup:${passengerId}`,
      });
      const q = await ctx.quotes.createQuote({
        passengerId,
        rideId: ride._id.toHexString(),
        pickup: { address: 'Start', location: [72.83, 21.17] },
        drop: { address: 'End', location: [72.85, 21.17] },
        seats: 1,
      });
      quotes.push(q.id);
    }

    const attempts = await Promise.allSettled(
      passengers.map((passengerId, idx) =>
        ctx.bookings.createBooking({
          passengerId,
          quoteId: quotes[idx]!,
          idempotencyKey: `race-book-000${String(idx)}`,
        }),
      ),
    );

    const winners = attempts.filter((a) => a.status === 'fulfilled');
    const losers = attempts.filter((a) => a.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    for (const l of losers) {
      expect(l.reason).toBeInstanceOf(AppError);
      expect((l.reason as AppError).code).toBe('SEGMENT_CAPACITY_UNAVAILABLE');
    }
    expect(ctx.world.bookings).toHaveLength(1);
    expect(ctx.world.holds).toHaveLength(1);

    // Mutate routeVersion -> stale quote rejected cleanly.
    ctx.world.rides[0]!.route.routeVersion = 2;
    await expect(
      ctx.bookings.createBooking({
        passengerId: passengers[0]!,
        quoteId: quotes[0]!,
        idempotencyKey: 'stale-route-001',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});
