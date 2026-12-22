import { jest } from '@jest/globals';
import { Types, type ClientSession } from 'mongoose';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';
import type { PayoutRequestDocument } from '../../../src/modules/payouts/payout.model.js';
import {
  createPayoutService,
  type PayoutStore,
} from '../../../src/modules/payouts/payout.service.js';
import { computeLedgerDelta } from '../../../src/modules/wallet/ledger.js';
import type {
  WalletDocument,
  WalletTransactionDocument,
} from '../../../src/modules/wallet/wallet.model.js';
import {
  createWalletService,
  type WalletLedgerStore,
} from '../../../src/modules/wallet/wallet.service.js';
import type { PayoutGateway } from '../../../src/services/payments/razorpayx-provider.js';
import type { KycStatus } from '../../../src/types/enums.js';
import { paise } from '../../../src/utils/money.js';

interface World {
  payouts: PayoutRequestDocument[];
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
  outbox: OutboxEventDocument[];
  kycStatus: KycStatus;
}

function cloneWorld(w: World): World {
  return {
    payouts: w.payouts.map((p) => ({ ...p })),
    wallets: w.wallets.map((x) => ({ ...x })),
    txs: w.txs.map((t) => ({ ...t })),
    outbox: w.outbox.map((o) => ({ ...o })),
    kycStatus: w.kycStatus,
  };
}

function createPayoutWorld(initialKyc: KycStatus = 'approved') {
  const world: World = { payouts: [], wallets: [], txs: [], outbox: [], kycStatus: initialKyc };
  const sessions = new WeakMap<object, World>();
  let tick = 0;
  let txQueue = Promise.resolve();
  const active = (s?: ClientSession) => (s && sessions.has(s) ? sessions.get(s)! : world);
  const nextDate = () => {
    tick += 1;
    return new Date(Date.UTC(2026, 5, 1, 14, 0, tick));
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

  const payoutStore: PayoutStore = {
    runInTransaction,
    getDriverKycStatus: (_driverId, s) => Promise.resolve(active(s).kycStatus),
    findById: (id, s) =>
      Promise.resolve(active(s).payouts.find((p) => p._id.toHexString() === id) ?? null),
    findByIdempotencyKey: (key, s) =>
      Promise.resolve(active(s).payouts.find((p) => p.idempotencyKey === key) ?? null),
    findByGatewayPayoutId: (gid, s) =>
      Promise.resolve(active(s).payouts.find((p) => p.gatewayPayoutId === gid) ?? null),
    createPayout: (doc, s) => {
      const now = nextDate();
      const saved: PayoutRequestDocument = {
        ...doc,
        status: 'requested',
        createdAt: now,
        updatedAt: now,
      };
      active(s).payouts.push(saved);
      return Promise.resolve({ ...saved });
    },
    transitionIfStatus: ({ payoutId, fromStatuses, toStatus, set, session }) => {
      const p = active(session).payouts.find(
        (item) => item._id.toHexString() === payoutId && fromStatuses.includes(item.status),
      );
      if (!p) return Promise.resolve(null);
      Object.assign(p, set, { status: toStatus, updatedAt: nextDate() });
      return Promise.resolve({ ...p });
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
  return { world, wallet, payoutStore };
}

const newId = () => new Types.ObjectId().toHexString();

describe('driver payouts — eligibility, approval, webhook & failure compensation (F14)', () => {
  it('enforces min payout & KYC approval, holds funds, approves via RazorpayX, and settles idempotently on webhook', async () => {
    const { world, wallet, payoutStore } = createPayoutWorld('pending');
    const gateway: PayoutGateway = {
      createPayout: jest.fn(() =>
        Promise.resolve({ gatewayPayoutId: 'pout_123', status: 'processing' as const }),
      ),
    };
    const service = createPayoutService({ wallet, gateway, store: payoutStore });
    const driverId = newId();
    const adminId = newId();

    await wallet.recordLedgerEntry({
      userId: driverId,
      ownerRole: 'driver',
      type: 'credit',
      source: 'ride_earning',
      amountPaise: 50_000,
      referenceType: 'booking',
      referenceId: newId(),
      idempotencyKey: 'earn:seed',
    });

    await expect(
      service.requestPayout({
        driverId,
        amountPaise: 5_000,
        method: 'bank_transfer',
        idempotencyKey: 'pout-small-1',
      }),
    ).rejects.toMatchObject({ code: 'PAYOUT_BELOW_MINIMUM', statusCode: 422 });

    await expect(
      service.requestPayout({
        driverId,
        amountPaise: 20_000,
        method: 'bank_transfer',
        idempotencyKey: 'pout-kyc-001',
      }),
    ).rejects.toMatchObject({ code: 'KYC_NOT_APPROVED', statusCode: 403 });

    world.kycStatus = 'approved';
    const req1 = await service.requestPayout({
      driverId,
      amountPaise: 20_000,
      method: 'bank_transfer',
      idempotencyKey: 'pout-ok-0001',
    });
    expect(req1.replayed).toBe(false);
    expect(req1.wallet.availableBalancePaise).toBe(30_000);
    expect(req1.wallet.heldBalancePaise).toBe(20_000);

    // Concurrent overdraw rejected cleanly.
    await expect(
      service.requestPayout({
        driverId,
        amountPaise: 35_000,
        method: 'bank_transfer',
        idempotencyKey: 'pout-overdraw-1',
      }),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_WALLET_BALANCE', statusCode: 409 });

    const approved = await service.approveAndInitiatePayout({ payoutId: req1.payout.id, adminId });
    expect(approved.payout.status).toBe('processing');
    expect(approved.payout.gatewayPayoutId).toBe('pout_123');

    // Duplicate webhook settles exactly once; late `failed` never downgrades `paid`.
    const paid = await service.handlePayoutWebhook({
      gatewayPayoutId: 'pout_123',
      status: 'processed',
      utr: 'UTR999888',
    });
    expect(paid.payout.status).toBe('paid');
    expect(paid.payout.utr).toBe('UTR999888');

    const dup = await service.handlePayoutWebhook({
      gatewayPayoutId: 'pout_123',
      status: 'processed',
    });
    expect(dup.replayed).toBe(true);

    const lateFail = await service.handlePayoutWebhook({
      gatewayPayoutId: 'pout_123',
      status: 'failed',
    });
    expect(lateFail.payout.status).toBe('paid');

    const recon = await wallet.reconcileWallet(driverId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(30_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
    expect(recon.actual.lifetimeDebitPaise).toBe(20_000);
  });

  it('compensates failed RazorpayX initiation by restoring held funds exactly once', async () => {
    const { wallet, payoutStore, world } = createPayoutWorld('approved');
    const failingGateway: PayoutGateway = {
      createPayout: jest.fn(() => Promise.reject(new Error('RazorpayX timeout'))),
    };
    const service = createPayoutService({ wallet, gateway: failingGateway, store: payoutStore });
    const driverId = newId();

    await wallet.recordLedgerEntry({
      userId: driverId,
      ownerRole: 'driver',
      type: 'credit',
      source: 'ride_earning',
      amountPaise: 30_000,
      referenceType: 'booking',
      referenceId: newId(),
      idempotencyKey: 'earn:comp',
    });
    const req = await service.requestPayout({
      driverId,
      amountPaise: 25_000,
      method: 'upi',
      idempotencyKey: 'pout-fail-001',
    });

    const failed = await service.approveAndInitiatePayout({
      payoutId: req.payout.id,
      adminId: newId(),
    });
    expect(failed.payout.status).toBe('failed');
    expect(world.outbox.some((o) => o.eventType === 'payout.failed')).toBe(true);

    const recon = await wallet.reconcileWallet(driverId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(30_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
  });

  it('releases held funds when admin rejects a requested payout', async () => {
    const { wallet, payoutStore } = createPayoutWorld('approved');
    const service = createPayoutService({
      wallet,
      gateway: { createPayout: jest.fn(() => Promise.reject(new Error('should not call'))) },
      store: payoutStore,
    });
    const driverId = newId();

    await wallet.recordLedgerEntry({
      userId: driverId,
      ownerRole: 'driver',
      type: 'credit',
      source: 'ride_earning',
      amountPaise: 20_000,
      referenceType: 'booking',
      referenceId: newId(),
      idempotencyKey: 'earn:rej',
    });
    const req = await service.requestPayout({
      driverId,
      amountPaise: 15_000,
      method: 'bank_transfer',
      idempotencyKey: 'pout-rej-001',
    });

    const rejected = await service.rejectPayout({
      payoutId: req.payout.id,
      adminId: newId(),
      remarks: 'IFSC mismatch',
    });
    expect(rejected.payout.status).toBe('rejected');

    const recon = await wallet.reconcileWallet(driverId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(20_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
  });
});
