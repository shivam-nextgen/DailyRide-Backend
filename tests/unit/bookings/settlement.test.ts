import { Types, type ClientSession } from 'mongoose';
import type { BookingDocument } from '../../../src/modules/bookings/booking.model.js';
import {
  createSettlementService,
  type SettlementStore,
} from '../../../src/modules/bookings/settlement.service.js';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';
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
  bookings: BookingDocument[];
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
  holds: WalletHoldDocument[];
  outbox: OutboxEventDocument[];
  driverStats: { totalRides: number; totalEarningsPaise: number };
}

function cloneWorld(w: World): World {
  return {
    bookings: w.bookings.map((b) => ({ ...b })),
    wallets: w.wallets.map((x) => ({ ...x })),
    txs: w.txs.map((t) => ({ ...t })),
    holds: w.holds.map((h) => ({ ...h })),
    outbox: w.outbox.map((o) => ({ ...o })),
    driverStats: { ...w.driverStats },
  };
}

function createSettlementWorld(booking: BookingDocument) {
  const world: World = {
    bookings: [{ ...booking }],
    wallets: [],
    txs: [],
    holds: [],
    outbox: [],
    driverStats: { totalRides: 0, totalEarningsPaise: 0 },
  };
  const sessions = new WeakMap<object, World>();
  let tick = 0;
  const active = (s?: ClientSession) => (s && sessions.has(s) ? sessions.get(s)! : world);
  const nextDate = () => {
    tick += 1;
    return new Date(Date.UTC(2026, 5, 1, 12, 0, tick));
  };

  async function runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    outer?: ClientSession,
  ): Promise<T> {
    if (outer) return work(outer);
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
  }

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
        createdAt: now,
        updatedAt: now,
      };
      active(s).holds.push(doc);
      return Promise.resolve({ ...doc });
    },
    updateReleasedIfUnchanged: () => Promise.resolve(null),
    markSettledIfActive: ({
      bookingId,
      expectedReleasedPaise,
      settledFarePaise,
      nextReleasedPaise,
      settledAt,
      releasedAt,
      session,
    }) => {
      const h = active(session).holds.find(
        (item) =>
          item.bookingId.toHexString() === bookingId &&
          item.status === 'active' &&
          item.releasedPaise === expectedReleasedPaise,
      );
      if (!h) return Promise.resolve(null);
      h.status = 'settled';
      h.settledFarePaise = settledFarePaise;
      h.releasedPaise = nextReleasedPaise;
      h.settledAt = settledAt;
      if (releasedAt) h.releasedAt = releasedAt;
      return Promise.resolve({ ...h });
    },
    markExceptionIfActive: ({ bookingId, session }) => {
      const h = active(session).holds.find(
        (item) => item.bookingId.toHexString() === bookingId && item.status === 'active',
      );
      if (!h) return Promise.resolve(null);
      h.status = 'exception';
      return Promise.resolve({ ...h });
    },
  };

  const settlementStore: SettlementStore = {
    runInTransaction,
    findBookingById: (id, s) =>
      Promise.resolve(active(s).bookings.find((b) => b._id.toHexString() === id) ?? null),
    markBookingPaidIfHeld: (id, s) => {
      const b = active(s).bookings.find(
        (item) =>
          item._id.toHexString() === id &&
          item.status === 'completed' &&
          item.paymentStatus === 'held',
      );
      if (!b) return Promise.resolve(null);
      b.paymentStatus = 'paid';
      return Promise.resolve({ ...b });
    },
    markBookingExceptionIfHeld: (id, aboveHoldPaise, s) => {
      const b = active(s).bookings.find(
        (item) =>
          item._id.toHexString() === id &&
          item.status === 'completed' &&
          item.paymentStatus === 'held',
      );
      if (!b) return Promise.resolve(null);
      b.paymentStatus = 'settlement_exception';
      b.aboveHoldPaise = aboveHoldPaise;
      return Promise.resolve({ ...b });
    },
    incrementDriverRideStats: (_driverId, earningPaise, s) => {
      active(s).driverStats.totalRides += 1;
      active(s).driverStats.totalEarningsPaise += earningPaise;
      return Promise.resolve();
    },
    insertOutboxEventIdempotent: (input, s) => {
      const target = active(s);
      if (target.outbox.some((o) => o.dedupeKey === input.dedupeKey)) return Promise.resolve();
      target.outbox.push({
        _id: new Types.ObjectId(),
        ...input,
        status: 'pending',
        attempts: 0,
        createdAt: nextDate(),
        updatedAt: nextDate(),
      });
      return Promise.resolve();
    },
  };

  const wallet = createWalletService({ store: walletStore });
  const walletHolds = createWalletHoldService({ wallet, store: holdStore });
  const settlement = createSettlementService({ wallet, walletHolds, store: settlementStore });

  return { world, wallet, walletStore, walletHolds, settlement, settlementStore };
}

function makeCompletedBooking(finalFarePaise: number, heldFarePaise = 10_000): BookingDocument {
  const now = new Date('2026-06-01T10:00:00.000Z');
  const commissionPaise = Math.round((finalFarePaise * 500) / 10_000);
  const driverEarningPaise = finalFarePaise - commissionPaise;
  return {
    _id: new Types.ObjectId(),
    bookingCode: 'DR-SETTLE01',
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
    segmentDistanceMeters: 5_000,
    segmentIndexes: [0, 1],
    fareSnapshot: {
      fullRoutePricePerSeatPaise: 20_000,
      segmentFraction: 0.5,
      segmentDistanceMeters: 5_000,
      canonicalDistanceMeters: 10_000,
      seats: 1,
      rawFarePaise: heldFarePaise,
      minimumFarePaise: 2_000,
      minimumFareApplied: false,
      farePaise: heldFarePaise,
      commissionBasisPoints: 500,
      commissionPercent: 5,
      commissionPaise: Math.round((heldFarePaise * 500) / 10_000),
      taxPaise: 0,
      driverEarningPaise: heldFarePaise - Math.round((heldFarePaise * 500) / 10_000),
      totalPassengerPayablePaise: heldFarePaise,
      currency: 'INR',
      cityConfigVersion: 1,
      pricingVersion: 1,
      calculatedAt: now,
    },
    finalFareSnapshot: {
      fullRoutePricePerSeatPaise: 20_000,
      segmentFraction: 0.4,
      segmentDistanceMeters: 4_000,
      canonicalDistanceMeters: 10_000,
      seats: 1,
      rawFarePaise: finalFarePaise,
      minimumFarePaise: 2_000,
      minimumFareApplied: false,
      farePaise: finalFarePaise,
      commissionBasisPoints: 500,
      commissionPercent: 5,
      commissionPaise,
      taxPaise: 0,
      driverEarningPaise,
      totalPassengerPayablePaise: finalFarePaise,
      currency: 'INR',
      cityConfigVersion: 1,
      pricingVersion: 1,
      calculatedAt: now,
    },
    walletHoldId: new Types.ObjectId(),
    capacityReservationId: new Types.ObjectId(),
    paymentStatus: 'held',
    status: 'completed',
    idempotencyKey: 'idem-settle-1',
    rideOtpAttempts: 0,
    cancellationFeePaise: 0,
    refundPaise: 0,
    createdAt: now,
    updatedAt: now,
  };
}

const newId = () => new Types.ObjectId().toHexString();

describe('passenger settlement and driver earning (F12)', () => {
  it('settles exact final fare from held funds, releases unused hold, credits driver net earning, and replays idempotently', async () => {
    const booking = makeCompletedBooking(8_000, 10_000); // ₹80 final vs ₹100 held -> ₹20 released, ₹76 to driver, ₹4 commission
    const { world, wallet, walletHolds, settlement } = createSettlementWorld(booking);
    const passengerId = booking.passengerId.toHexString();
    const driverId = booking.driverId.toHexString();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 15_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:s1',
    });
    await walletHolds.placeHold({
      passengerId,
      bookingId: booking._id.toHexString(),
      estimatedFarePaise: 10_000,
    });

    const settled = await settlement.settleCompletedBooking({
      bookingId: booking._id.toHexString(),
    });
    expect(settled).toMatchObject({
      outcome: 'settled',
      settledPaise: 8_000,
      releasedRemainderPaise: 2_000,
      commissionPaise: 400,
      driverEarningPaise: 7_600,
      aboveHoldPaise: 0,
      replayed: false,
    });
    expect(world.bookings[0]?.paymentStatus).toBe('paid');
    expect(world.holds[0]?.status).toBe('settled');
    expect(world.driverStats).toEqual({ totalRides: 1, totalEarningsPaise: 7_600 });
    expect(world.outbox[0]?.eventType).toBe('booking.settled');

    // Both wallets reconcile to the exact single paisa!
    const pRecon = await wallet.reconcileWallet(passengerId);
    expect(pRecon.balanced).toBe(true);
    expect(pRecon.actual.availableBalancePaise).toBe(7_000); // 15k - 8k
    expect(pRecon.actual.heldBalancePaise).toBe(0);

    const dRecon = await wallet.reconcileWallet(driverId);
    expect(dRecon.balanced).toBe(true);
    expect(dRecon.actual.availableBalancePaise).toBe(7_600);

    // Duplicate settlement is a safe no-op.
    const replay = await settlement.settleCompletedBooking({
      bookingId: booking._id.toHexString(),
    });
    expect(replay.replayed).toBe(true);
    expect(replay.outcome).toBe('already_settled');
    expect((await wallet.getWallet(driverId))?.availableBalancePaise).toBe(7_600);
  });

  it('creates settlement_exception when final fare exceeds held funds — never overdraws and never credits driver', async () => {
    const booking = makeCompletedBooking(12_000, 10_000); // ₹120 final > ₹100 held!
    const { world, wallet, walletHolds, settlement } = createSettlementWorld(booking);
    const passengerId = booking.passengerId.toHexString();
    const driverId = booking.driverId.toHexString();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 50_000, // Even with extra available balance, NEVER debit above hold!
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:exc',
    });
    await walletHolds.placeHold({
      passengerId,
      bookingId: booking._id.toHexString(),
      estimatedFarePaise: 10_000,
    });

    const result = await settlement.settleCompletedBooking({
      bookingId: booking._id.toHexString(),
    });
    expect(result).toMatchObject({
      outcome: 'exception',
      settledPaise: 0,
      driverEarningPaise: 0,
      aboveHoldPaise: 2_000,
      replayed: false,
    });
    expect(world.bookings[0]?.paymentStatus).toBe('settlement_exception');
    expect(world.holds[0]?.status).toBe('exception');
    expect(world.outbox[0]?.eventType).toBe('admin.settlement_exception');
    expect(await wallet.getWallet(driverId)).toBeNull(); // driver NOT credited!
    expect((await wallet.getWallet(passengerId))?.availableBalancePaise).toBe(40_000);
    expect((await wallet.getWallet(passengerId))?.heldBalancePaise).toBe(10_000);
  });

  it('rolls back passenger settlement if driver earning credit fails', async () => {
    const booking = makeCompletedBooking(10_000, 10_000);
    const { world, wallet, walletStore, walletHolds, settlementStore } =
      createSettlementWorld(booking);
    const passengerId = booking.passengerId.toHexString();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 10_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:rb',
    });
    await walletHolds.placeHold({
      passengerId,
      bookingId: booking._id.toHexString(),
      estimatedFarePaise: 10_000,
    });

    const failingSettlement = createSettlementService({
      wallet: createWalletService({
        store: {
          ...walletStore,
          appendTransaction: (input, s) => {
            if (input.source === 'ride_earning') {
              return Promise.reject(new Error('driver wallet write failed'));
            }
            return walletStore.appendTransaction(input, s);
          },
        },
      }),
      walletHolds,
      store: settlementStore,
    });

    await expect(
      failingSettlement.settleCompletedBooking({ bookingId: booking._id.toHexString() }),
    ).rejects.toThrow('driver wallet write failed');

    expect(world.bookings[0]?.paymentStatus).toBe('held');
    expect(world.holds[0]?.status).toBe('active');
    expect((await wallet.getWallet(passengerId))?.heldBalancePaise).toBe(10_000);
    expect(world.driverStats.totalRides).toBe(0);
  });
});
