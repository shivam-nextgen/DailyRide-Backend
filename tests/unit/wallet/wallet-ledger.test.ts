import { Types, type ClientSession } from 'mongoose';
import {
  computeLedgerDelta,
  isBalanceIdentityValid,
  reconcileWalletLedger,
  zeroBalances,
} from '../../../src/modules/wallet/ledger.js';
import {
  WalletModel,
  WalletTransactionModel,
  type WalletDocument,
  type WalletTransactionDocument,
} from '../../../src/modules/wallet/wallet.model.js';
import {
  createWalletService,
  type WalletLedgerStore,
} from '../../../src/modules/wallet/wallet.service.js';
import { paise } from '../../../src/utils/money.js';

interface MemoryState {
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
}

function cloneState(state: MemoryState): MemoryState {
  return {
    wallets: state.wallets.map((w) => ({
      ...w,
      _id: new Types.ObjectId(w._id),
      userId: new Types.ObjectId(w.userId),
      createdAt: new Date(w.createdAt),
      updatedAt: new Date(w.updatedAt),
    })),
    txs: state.txs.map((t) => ({
      ...t,
      _id: new Types.ObjectId(t._id),
      walletId: new Types.ObjectId(t.walletId),
      userId: new Types.ObjectId(t.userId),
      referenceId: new Types.ObjectId(t.referenceId),
      createdAt: new Date(t.createdAt),
    })),
  };
}

function createInMemoryWalletStore(): { store: WalletLedgerStore; state: MemoryState } {
  const state: MemoryState = { wallets: [], txs: [] };
  const sessionStates = new WeakMap<object, MemoryState>();
  let txQueue = Promise.resolve();
  let tick = 0;

  const active = (session?: ClientSession): MemoryState =>
    session && sessionStates.has(session) ? sessionStates.get(session)! : state;

  const nextDate = () => {
    tick += 1;
    return new Date(Date.UTC(2026, 5, 1, 10, 0, tick));
  };

  const store: WalletLedgerStore = {
    async runInTransaction(work, outerSession) {
      if (outerSession) return work(outerSession);
      const run = txQueue.then(async () => {
        const fakeSession = {} as ClientSession;
        const working = cloneState(state);
        sessionStates.set(fakeSession, working);
        try {
          const result = await work(fakeSession);
          state.wallets = working.wallets;
          state.txs = working.txs;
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
    },

    findWalletByUserId(userId, session) {
      const found = active(session).wallets.find((w) => w.userId.toHexString() === userId);
      return Promise.resolve(found ? { ...found } : null);
    },

    createWallet(input, session) {
      const target = active(session);
      if (target.wallets.some((w) => w.userId.toHexString() === input.userId)) {
        return Promise.reject(Object.assign(new Error('dup wallet'), { code: 11000 }));
      }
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
      target.wallets.push(doc);
      return Promise.resolve({ ...doc });
    },

    applyBalanceDelta({ walletId, type, amountPaise, allowedStatuses, session }) {
      const wallet = active(session).wallets.find(
        (w) => w._id.toHexString() === walletId && allowedStatuses.includes(w.status),
      );
      if (!wallet) return Promise.resolve(null);

      try {
        const next = computeLedgerDelta(
          {
            availableBalancePaise: paise(wallet.availableBalancePaise),
            heldBalancePaise: paise(wallet.heldBalancePaise),
            lifetimeCreditPaise: paise(wallet.lifetimeCreditPaise),
            lifetimeDebitPaise: paise(wallet.lifetimeDebitPaise),
          },
          type,
          amountPaise,
        );
        wallet.availableBalancePaise = next.availableBalancePaise;
        wallet.heldBalancePaise = next.heldBalancePaise;
        wallet.lifetimeCreditPaise = next.lifetimeCreditPaise;
        wallet.lifetimeDebitPaise = next.lifetimeDebitPaise;
        wallet.updatedAt = nextDate();
        return Promise.resolve({ ...wallet });
      } catch {
        return Promise.resolve(null);
      }
    },

    findTransactionByIdempotencyKey(idempotencyKey, session) {
      const found = active(session).txs.find((t) => t.idempotencyKey === idempotencyKey);
      return Promise.resolve(found ? { ...found } : null);
    },

    appendTransaction(input, session) {
      const target = active(session);
      if (target.txs.some((t) => t.idempotencyKey === input.idempotencyKey)) {
        return Promise.reject(Object.assign(new Error('dup idempotencyKey'), { code: 11000 }));
      }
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
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        createdAt: nextDate(),
      };
      target.txs.push(doc);
      return Promise.resolve({ ...doc });
    },

    listTransactions({ userId, limit, beforeCreatedAt, session }) {
      const docs = active(session)
        .txs.filter(
          (t) =>
            t.userId.toHexString() === userId &&
            (!beforeCreatedAt || t.createdAt.getTime() < beforeCreatedAt.getTime()),
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit);
      return Promise.resolve(docs.map((t) => ({ ...t })));
    },

    listTransactionsForReconciliation({ walletId, maxEntries, session }) {
      const docs = active(session)
        .txs.filter((t) => t.walletId.toHexString() === walletId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, maxEntries);
      return Promise.resolve(docs.map((t) => ({ ...t })));
    },
  };

  return { store, state };
}

const newId = () => new Types.ObjectId().toHexString();

describe('wallet ledger pure arithmetic', () => {
  it('tracks credit, hold, partial settlement, release, and debit in exact integer paise', () => {
    let b = zeroBalances();
    b = computeLedgerDelta(b, 'credit', 50_000); // ₹500.00
    expect(b).toEqual({
      availableBalancePaise: 50_000,
      heldBalancePaise: 0,
      lifetimeCreditPaise: 50_000,
      lifetimeDebitPaise: 0,
    });

    b = computeLedgerDelta(b, 'hold', 20_000); // hold ₹200.00
    expect(b).toEqual({
      availableBalancePaise: 30_000,
      heldBalancePaise: 20_000,
      lifetimeCreditPaise: 50_000,
      lifetimeDebitPaise: 0,
    });

    b = computeLedgerDelta(b, 'settlement', 17_500); // final fare ₹175.00
    expect(b).toEqual({
      availableBalancePaise: 30_000,
      heldBalancePaise: 2_500,
      lifetimeCreditPaise: 50_000,
      lifetimeDebitPaise: 17_500,
    });

    b = computeLedgerDelta(b, 'release', 2_500); // release unused ₹25.00
    expect(b).toEqual({
      availableBalancePaise: 32_500,
      heldBalancePaise: 0,
      lifetimeCreditPaise: 50_000,
      lifetimeDebitPaise: 17_500,
    });

    b = computeLedgerDelta(b, 'debit', 2_500); // direct debit ₹25.00
    expect(b).toEqual({
      availableBalancePaise: 30_000,
      heldBalancePaise: 0,
      lifetimeCreditPaise: 50_000,
      lifetimeDebitPaise: 20_000,
    });
    expect(isBalanceIdentityValid(b)).toBe(true);
  });

  it('rejects floats, zero/negative amounts, overdraws, and over-releases', () => {
    const funded = computeLedgerDelta(zeroBalances(), 'credit', 1_000);
    expect(() => computeLedgerDelta(funded, 'credit', 0)).toThrow(/positive integer/);
    expect(() => computeLedgerDelta(funded, 'credit', -10)).toThrow(/positive integer/);
    expect(() => computeLedgerDelta(funded, 'credit', 10.5)).toThrow(/positive integer/);
    expect(() => computeLedgerDelta(funded, 'debit', 1_001)).toThrow(/Insufficient available/);
    expect(() => computeLedgerDelta(funded, 'hold', 1_001)).toThrow(/Insufficient available/);
    expect(() => computeLedgerDelta(funded, 'release', 1)).toThrow(/Held wallet balance/);
    expect(() => computeLedgerDelta(funded, 'settlement', 1)).toThrow(/Held wallet balance/);
  });

  it('detects ledger snapshot tampering and wallet balance drift in reconciliation', () => {
    const badSnapshot = reconcileWalletLedger(
      {
        availableBalancePaise: paise(10_000),
        heldBalancePaise: paise(0),
        lifetimeCreditPaise: paise(10_000),
        lifetimeDebitPaise: paise(0),
      },
      [
        {
          id: newId(),
          idempotencyKey: 'k1',
          type: 'credit',
          amountPaise: 10_000,
          availableAfterPaise: 9_999, // tampered by 1 paisa
          heldAfterPaise: 0,
        },
      ],
    );
    expect(badSnapshot.balanced).toBe(false);
    expect(badSnapshot.discrepancies.some((d) => d.includes('snapshot mismatch'))).toBe(true);
  });
});

describe('wallet Mongoose models', () => {
  it('enforces the wallet balance identity invariant on validation', async () => {
    const valid = new WalletModel({
      userId: new Types.ObjectId(),
      ownerRole: 'passenger',
      availableBalancePaise: 700,
      heldBalancePaise: 300,
      lifetimeCreditPaise: 1_500,
      lifetimeDebitPaise: 500,
    });
    await expect(valid.validate()).resolves.toBeUndefined();

    const invalid = new WalletModel({
      userId: new Types.ObjectId(),
      ownerRole: 'passenger',
      availableBalancePaise: 701,
      heldBalancePaise: 300,
      lifetimeCreditPaise: 1_500,
      lifetimeDebitPaise: 500,
    });
    await expect(invalid.validate()).rejects.toThrow(/must equal/);
  });

  it('blocks updates and deletes on append-only WalletTransactionModel', async () => {
    const tx = new WalletTransactionModel({
      walletId: new Types.ObjectId(),
      userId: new Types.ObjectId(),
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 5_000,
      availableAfterPaise: 5_000,
      heldAfterPaise: 0,
      referenceType: 'payment',
      referenceId: new Types.ObjectId(),
      idempotencyKey: 'topup:order_1',
    });
    await expect(tx.validate()).resolves.toBeUndefined();

    await expect(
      WalletTransactionModel.updateOne({ _id: tx._id }, { $set: { amountPaise: 999 } }),
    ).rejects.toThrow(/append-only/);
    await expect(WalletTransactionModel.deleteOne({ _id: tx._id })).rejects.toThrow(/append-only/);
  });
});

describe('wallet service — foundation & reconciliation', () => {
  it('records immutable entries idempotently and reconciles to exact paise', async () => {
    const { store } = createInMemoryWalletStore();
    const service = createWalletService({ store });
    const userId = newId();
    const paymentRef = newId();
    const bookingRef = newId();

    const credit1 = await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 25_000,
      referenceType: 'payment',
      referenceId: paymentRef,
      idempotencyKey: `topup:${paymentRef}`,
    });
    expect(credit1.replayed).toBe(false);
    expect(credit1.wallet.availableBalancePaise).toBe(25_000);

    // Identical retry returns existing entry without double-crediting.
    const replay = await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 25_000,
      referenceType: 'payment',
      referenceId: paymentRef,
      idempotencyKey: `topup:${paymentRef}`,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.entry.id).toBe(credit1.entry.id);

    // Reusing key with different amount must fail.
    await expect(
      service.recordLedgerEntry({
        userId,
        ownerRole: 'passenger',
        type: 'credit',
        source: 'razorpay_topup',
        amountPaise: 30_000,
        referenceType: 'payment',
        referenceId: paymentRef,
        idempotencyKey: `topup:${paymentRef}`,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'hold',
      source: 'ride_hold',
      amountPaise: 12_000,
      referenceType: 'booking',
      referenceId: bookingRef,
      idempotencyKey: `hold:${bookingRef}`,
    });
    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'settlement',
      source: 'ride_payment',
      amountPaise: 10_000,
      referenceType: 'booking',
      referenceId: bookingRef,
      idempotencyKey: `settle:${bookingRef}`,
    });
    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'release',
      source: 'ride_hold',
      amountPaise: 2_000,
      referenceType: 'booking',
      referenceId: bookingRef,
      idempotencyKey: `release:${bookingRef}`,
    });

    const recon = await service.reconcileWallet(userId);
    expect(recon.balanced).toBe(true);
    expect(recon.entryCount).toBe(4);
    expect(recon.expected).toEqual({
      availableBalancePaise: 15_000,
      heldBalancePaise: 0,
      lifetimeCreditPaise: 25_000,
      lifetimeDebitPaise: 10_000,
    });
  });

  it('prevents concurrent holds from overdrawing available balance', async () => {
    const { store } = createInMemoryWalletStore();
    const service = createWalletService({ store });
    const userId = newId();

    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 10_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:seed',
    });

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        service.recordLedgerEntry({
          userId,
          ownerRole: 'passenger',
          type: 'hold',
          source: 'ride_hold',
          amountPaise: 10_000,
          referenceType: 'booking',
          referenceId: newId(),
          idempotencyKey: `hold:${String(i)}`,
        }),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(4);

    const recon = await service.reconcileWallet(userId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(0);
    expect(recon.actual.heldBalancePaise).toBe(10_000);
  });

  it('blocks role mismatches and enforces frozen/closed wallet policies', async () => {
    const { store, state } = createInMemoryWalletStore();
    const service = createWalletService({ store });
    const userId = newId();

    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 10_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'topup:role',
    });
    await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'hold',
      source: 'ride_hold',
      amountPaise: 4_000,
      referenceType: 'booking',
      referenceId: newId(),
      idempotencyKey: 'hold:role',
    });

    await expect(service.getOrCreateWallet({ userId, ownerRole: 'driver' })).rejects.toMatchObject({
      code: 'ROLE_MISMATCH',
      statusCode: 403,
    });

    // Freeze wallet: new holds/credits blocked, release of existing hold still permitted.
    state.wallets[0]!.status = 'frozen';
    await expect(
      service.recordLedgerEntry({
        userId,
        ownerRole: 'passenger',
        type: 'hold',
        source: 'ride_hold',
        amountPaise: 1_000,
        referenceType: 'booking',
        referenceId: newId(),
        idempotencyKey: 'hold:frozen',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });

    const released = await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'release',
      source: 'ride_hold',
      amountPaise: 4_000,
      referenceType: 'booking',
      referenceId: newId(),
      idempotencyKey: 'release:frozen',
    });
    expect(released.wallet.availableBalancePaise).toBe(10_000);
    expect(released.wallet.heldBalancePaise).toBe(0);
  });

  it('rolls back balance update if appending ledger entry fails', async () => {
    const { store, state } = createInMemoryWalletStore();
    const failingStore: WalletLedgerStore = {
      ...store,
      appendTransaction: () => Promise.reject(new Error('disk failure')),
    };
    const service = createWalletService({ store: failingStore });
    const userId = newId();

    await expect(
      service.recordLedgerEntry({
        userId,
        ownerRole: 'passenger',
        type: 'credit',
        source: 'razorpay_topup',
        amountPaise: 5_000,
        referenceType: 'payment',
        referenceId: newId(),
        idempotencyKey: 'topup:fail',
      }),
    ).rejects.toThrow('disk failure');

    expect(state.wallets).toHaveLength(0);
    expect(state.txs).toHaveLength(0);
  });
});
