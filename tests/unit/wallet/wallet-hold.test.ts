import { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../../src/errors/app-error.js';
import { computeLedgerDelta } from '../../../src/modules/wallet/ledger.js';
import {
  WalletHoldModel,
  type WalletHoldDocument,
} from '../../../src/modules/wallet/wallet-hold.model.js';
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

interface CombinedState {
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
  holds: WalletHoldDocument[];
}

function cloneCombined(s: CombinedState): CombinedState {
  return {
    wallets: s.wallets.map((w) => ({
      ...w,
      _id: new Types.ObjectId(w._id),
      userId: new Types.ObjectId(w.userId),
      createdAt: new Date(w.createdAt),
      updatedAt: new Date(w.updatedAt),
    })),
    txs: s.txs.map((t) => ({
      ...t,
      _id: new Types.ObjectId(t._id),
      walletId: new Types.ObjectId(t.walletId),
      userId: new Types.ObjectId(t.userId),
      referenceId: new Types.ObjectId(t.referenceId),
      createdAt: new Date(t.createdAt),
    })),
    holds: s.holds.map((h) => ({
      ...h,
      _id: new Types.ObjectId(h._id),
      walletId: new Types.ObjectId(h.walletId),
      passengerId: new Types.ObjectId(h.passengerId),
      bookingId: new Types.ObjectId(h.bookingId),
      ...(h.expiresAt ? { expiresAt: new Date(h.expiresAt) } : {}),
      ...(h.settledAt ? { settledAt: new Date(h.settledAt) } : {}),
      ...(h.releasedAt ? { releasedAt: new Date(h.releasedAt) } : {}),
      createdAt: new Date(h.createdAt),
      updatedAt: new Date(h.updatedAt),
    })),
  };
}

function createCombinedStores() {
  const state: CombinedState = { wallets: [], txs: [], holds: [] };
  const sessionStates = new WeakMap<object, CombinedState>();
  let txQueue = Promise.resolve();
  let tick = 0;

  const active = (session?: ClientSession): CombinedState =>
    session && sessionStates.has(session) ? sessionStates.get(session)! : state;

  const nextDate = () => {
    tick += 1;
    return new Date(Date.UTC(2026, 5, 1, 10, 0, tick));
  };

  async function runInTransaction<T>(
    work: (session: ClientSession) => Promise<T>,
    outerSession?: ClientSession,
  ): Promise<T> {
    if (outerSession) return work(outerSession);
    const run = txQueue.then(async () => {
      const fakeSession = {} as ClientSession;
      const working = cloneCombined(state);
      sessionStates.set(fakeSession, working);
      try {
        const result = await work(fakeSession);
        state.wallets = working.wallets;
        state.txs = working.txs;
        state.holds = working.holds;
        return result;
      } finally {
        sessionStates.delete(fakeSession);
      }
    });
    txQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const walletStore: WalletLedgerStore = {
    runInTransaction,
    findWalletByUserId: (userId, session) => {
      const found = active(session).wallets.find((w) => w.userId.toHexString() === userId);
      return Promise.resolve(found ? { ...found } : null);
    },
    createWallet: (input, session) => {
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
      active(session).wallets.push(doc);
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
        Object.assign(w, next, { updatedAt: nextDate() });
        return Promise.resolve({ ...w });
      } catch {
        return Promise.resolve(null);
      }
    },
    findTransactionByIdempotencyKey: (key, session) => {
      const found = active(session).txs.find((t) => t.idempotencyKey === key);
      return Promise.resolve(found ? { ...found } : null);
    },
    appendTransaction: (input, session) => {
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
        ...(input.description === undefined ? {} : { description: input.description }),
        createdAt: nextDate(),
      };
      active(session).txs.push(doc);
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
    findByBookingId: (bookingId, session) => {
      const found = active(session).holds.find((h) => h.bookingId.toHexString() === bookingId);
      return Promise.resolve(found ? { ...found } : null);
    },
    findExpiredActive: (now, limit, session) =>
      Promise.resolve(
        active(session)
          .holds.filter(
            (h) => h.status === 'active' && h.expiresAt && h.expiresAt.getTime() <= now.getTime(),
          )
          .sort((a, b) => a.expiresAt!.getTime() - b.expiresAt!.getTime())
          .slice(0, limit),
      ),
    createHold: (input, session) => {
      const target = active(session);
      if (target.holds.some((h) => h.bookingId.toHexString() === input.bookingId)) {
        return Promise.reject(Object.assign(new Error('dup bookingId'), { code: 11000 }));
      }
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
      target.holds.push(doc);
      return Promise.resolve({ ...doc });
    },
    updateReleasedIfUnchanged: ({
      bookingId,
      expectedReleasedPaise,
      nextReleasedPaise,
      markReleased,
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
      h.releasedPaise = nextReleasedPaise;
      if (markReleased) {
        h.status = 'released';
        if (releasedAt) h.releasedAt = releasedAt;
      }
      h.updatedAt = nextDate();
      return Promise.resolve({ ...h });
    },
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
      h.updatedAt = nextDate();
      return Promise.resolve({ ...h });
    },
    markExceptionIfActive: ({ bookingId, session }) => {
      const h = active(session).holds.find(
        (item) => item.bookingId.toHexString() === bookingId && item.status === 'active',
      );
      if (!h) return Promise.resolve(null);
      h.status = 'exception';
      h.updatedAt = nextDate();
      return Promise.resolve({ ...h });
    },
  };

  return { state, walletStore, holdStore };
}

const newId = () => new Types.ObjectId().toHexString();

describe('WalletHoldModel invariants', () => {
  it('rejects releasedPaise + settledFarePaise exceeding estimatedFarePaise', async () => {
    const valid = new WalletHoldModel({
      walletId: new Types.ObjectId(),
      passengerId: new Types.ObjectId(),
      bookingId: new Types.ObjectId(),
      estimatedFarePaise: 10_000,
      releasedPaise: 3_000,
      settledFarePaise: 7_000,
      status: 'settled',
    });
    await expect(valid.validate()).resolves.toBeUndefined();

    const invalid = new WalletHoldModel({
      walletId: new Types.ObjectId(),
      passengerId: new Types.ObjectId(),
      bookingId: new Types.ObjectId(),
      estimatedFarePaise: 10_000,
      releasedPaise: 4_000,
      settledFarePaise: 7_000,
      status: 'settled',
    });
    await expect(invalid.validate()).rejects.toThrow(/cannot exceed/);
  });
});

describe('wallet hold service — idempotency, partial/full release, expiry & concurrency', () => {
  it('places holds idempotently and supports safe partial then full release', async () => {
    const now = new Date('2026-06-01T10:00:00.000Z');
    const { walletStore, holdStore } = createCombinedStores();
    const wallet = createWalletService({ store: walletStore });
    const holds = createWalletHoldService({
      wallet,
      store: holdStore,
      clock: { now: () => now },
    });

    const passengerId = newId();
    const bookingId = newId();
    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 20_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:init',
    });

    const h1 = await holds.placeHold({
      passengerId,
      bookingId,
      estimatedFarePaise: 12_000,
      expiresAt: new Date('2026-06-01T10:15:00.000Z'),
    });
    expect(h1.replayed).toBe(false);
    expect(h1.wallet.availableBalancePaise).toBe(8_000);
    expect(h1.wallet.heldBalancePaise).toBe(12_000);

    // Identical retry is idempotent.
    const hReplay = await holds.placeHold({
      passengerId,
      bookingId,
      estimatedFarePaise: 12_000,
    });
    expect(hReplay.replayed).toBe(true);
    expect(hReplay.wallet.heldBalancePaise).toBe(12_000);

    // Partial release of ₹40 with explicit idempotency key.
    const p1 = await holds.releaseHold({
      bookingId,
      amountPaise: 4_000,
      idempotencyKey: `partial:${bookingId}:1`,
    });
    expect(p1).toMatchObject({
      outcome: 'partially_released',
      releasedAmountPaise: 4_000,
      remainingHeldPaise: 8_000,
    });

    // Retry of the same partial release key must NOT release another ₹40!
    const pReplay = await holds.releaseHold({
      bookingId,
      amountPaise: 4_000,
      idempotencyKey: `partial:${bookingId}:1`,
    });
    expect(pReplay).toMatchObject({
      outcome: 'replayed',
      releasedAmountPaise: 0,
      remainingHeldPaise: 8_000,
      replayed: true,
    });

    // Over-release rejected.
    await expect(holds.releaseHold({ bookingId, amountPaise: 9_000 })).rejects.toMatchObject({
      code: 'CONFLICT',
      statusCode: 409,
    });

    // Release remaining ₹80 -> transitions hold to `released`.
    const full = await holds.releaseHold({ bookingId });
    expect(full).toMatchObject({
      outcome: 'released',
      releasedAmountPaise: 8_000,
      remainingHeldPaise: 0,
    });
    expect(full.hold?.status).toBe('released');

    // Duplicate full release is a safe no-op.
    const dup = await holds.releaseHold({ bookingId });
    expect(dup).toMatchObject({ outcome: 'already_released', releasedAmountPaise: 0 });

    const recon = await wallet.reconcileWallet(passengerId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(20_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
  });

  it('prevents concurrent holds from overdrawing available balance', async () => {
    const { walletStore, holdStore, state } = createCombinedStores();
    const wallet = createWalletService({ store: walletStore });
    const holds = createWalletHoldService({ wallet, store: holdStore });
    const passengerId = newId();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 15_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:race',
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        holds.placeHold({
          passengerId,
          bookingId: newId(),
          estimatedFarePaise: 10_000,
        }),
      ),
    );

    const winners = attempts.filter((a) => a.status === 'fulfilled');
    const losers = attempts.filter((a) => a.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(5);
    for (const loser of losers) {
      expect(loser.reason).toBeInstanceOf(AppError);
      expect((loser.reason as AppError).code).toBe('INSUFFICIENT_WALLET_BALANCE');
    }

    expect(state.holds).toHaveLength(1);
    const recon = await wallet.reconcileWallet(passengerId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(5_000);
    expect(recon.actual.heldBalancePaise).toBe(10_000);
  });

  it('releases only expired active holds and rolls back ledger if hold creation fails', async () => {
    let currentTime = new Date('2026-06-01T10:00:00.000Z');
    const { walletStore, holdStore, state } = createCombinedStores();
    const wallet = createWalletService({ store: walletStore });
    const holds = createWalletHoldService({
      wallet,
      store: holdStore,
      clock: { now: () => currentTime },
    });
    const passengerId = newId();
    const expiredBooking = newId();
    const activeBooking = newId();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 20_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:expiry',
    });

    await holds.placeHold({
      passengerId,
      bookingId: expiredBooking,
      estimatedFarePaise: 7_000,
      expiresAt: new Date('2026-06-01T10:05:00.000Z'),
    });
    await holds.placeHold({
      passengerId,
      bookingId: activeBooking,
      estimatedFarePaise: 5_000,
      expiresAt: new Date('2026-06-01T10:30:00.000Z'),
    });

    // Advance clock to 10:10 -> only expiredBooking should be released.
    currentTime = new Date('2026-06-01T10:10:00.000Z');
    const summary = await holds.releaseExpiredHolds();
    expect(summary.releasedBookingIds).toEqual([expiredBooking]);
    expect(summary.failed).toEqual([]);

    const manualSkip = await holds.releaseHold({
      bookingId: activeBooking,
      allowExpiredOnly: true,
    });
    expect(manualSkip.outcome).toBe('not_expired');

    // Rollback ledger entry when hold persistence throws.
    const failingHoldService = createWalletHoldService({
      wallet,
      store: {
        ...holdStore,
        createHold: () => Promise.reject(new Error('hold write failed')),
      },
      clock: { now: () => currentTime },
    });

    const beforeBalance = (await wallet.getWallet(passengerId))!;
    await expect(
      failingHoldService.placeHold({
        passengerId,
        bookingId: newId(),
        estimatedFarePaise: 3_000,
      }),
    ).rejects.toThrow('hold write failed');

    const afterBalance = (await wallet.getWallet(passengerId))!;
    expect(afterBalance.availableBalancePaise).toBe(beforeBalance.availableBalancePaise);
    expect(afterBalance.heldBalancePaise).toBe(beforeBalance.heldBalancePaise);
    expect(state.holds).toHaveLength(2);
    expect((await wallet.reconcileWallet(passengerId)).balanced).toBe(true);
  });
});
