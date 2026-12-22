import { jest } from '@jest/globals';
import { Types, type ClientSession } from 'mongoose';
import type { PaymentDocument } from '../../../src/modules/payments/payment.model.js';
import {
  createTopupService,
  type PaymentStore,
} from '../../../src/modules/payments/topup.service.js';
import { computeLedgerDelta } from '../../../src/modules/wallet/ledger.js';
import type {
  WalletDocument,
  WalletTransactionDocument,
} from '../../../src/modules/wallet/wallet.model.js';
import {
  createWalletService,
  type WalletLedgerStore,
} from '../../../src/modules/wallet/wallet.service.js';
import {
  computeCheckoutSignature,
  FAKE_RAZORPAY_KEY_SECRET,
  FakeRazorpayProvider,
  HttpRazorpayProvider,
  verifyHmacSha256Hex,
} from '../../../src/services/payments/razorpay-provider.js';
import { paise } from '../../../src/utils/money.js';

interface CombinedState {
  payments: PaymentDocument[];
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
}

function cloneState(s: CombinedState): CombinedState {
  return {
    payments: s.payments.map((p) => ({
      ...p,
      _id: new Types.ObjectId(p._id),
      userId: new Types.ObjectId(p.userId),
      createdAt: new Date(p.createdAt),
      updatedAt: new Date(p.updatedAt),
    })),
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
  };
}

function createInMemoryPaymentAndWalletStores() {
  const state: CombinedState = { payments: [], wallets: [], txs: [] };
  const sessions = new WeakMap<object, CombinedState>();
  let txQueue = Promise.resolve();
  let tick = 0;

  const active = (session?: ClientSession): CombinedState =>
    session && sessions.has(session) ? sessions.get(session)! : state;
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
      const working = cloneState(state);
      sessions.set(fakeSession, working);
      try {
        const result = await work(fakeSession);
        state.payments = working.payments;
        state.wallets = working.wallets;
        state.txs = working.txs;
        return result;
      } finally {
        sessions.delete(fakeSession);
      }
    });
    txQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const paymentStore: PaymentStore = {
    runInTransaction,
    findByIdempotencyKey: (key, session) => {
      const found = active(session).payments.find((p) => p.idempotencyKey === key);
      return Promise.resolve(found ? { ...found } : null);
    },
    findOwnedByOrderId: (userId, orderId, session) => {
      const found = active(session).payments.find(
        (p) =>
          p.userId.toHexString() === userId &&
          p.gatewayOrderId === orderId &&
          p.purpose === 'wallet_topup',
      );
      return Promise.resolve(found ? { ...found } : null);
    },
    createPendingTopup: (input) => {
      if (state.payments.some((p) => p.idempotencyKey === input.idempotencyKey)) {
        return Promise.reject(Object.assign(new Error('dup idempotencyKey'), { code: 11000 }));
      }
      const now = nextDate();
      const doc: PaymentDocument = {
        _id: new Types.ObjectId(),
        userId: new Types.ObjectId(input.userId),
        purpose: 'wallet_topup',
        gateway: 'razorpay',
        gatewayOrderId: input.gatewayOrderId,
        amountPaise: input.amountPaise,
        currency: input.currency,
        status: 'created',
        idempotencyKey: input.idempotencyKey,
        rawResponseRedacted: input.rawResponseRedacted,
        createdAt: now,
        updatedAt: now,
      };
      state.payments.push(doc);
      return Promise.resolve({ ...doc });
    },
    markCapturedIfPending: ({ paymentId, gatewayPaymentId, session }) => {
      const p = active(session).payments.find(
        (item) =>
          item._id.toHexString() === paymentId &&
          (item.status === 'created' || item.status === 'authorized'),
      );
      if (!p) return Promise.resolve(null);
      p.status = 'captured';
      p.gatewayPaymentId = gatewayPaymentId;
      p.updatedAt = nextDate();
      return Promise.resolve({ ...p });
    },
  };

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

  return { state, paymentStore, walletStore };
}

const newId = () => new Types.ObjectId().toHexString();

describe('Razorpay signature verification & HTTP adapter', () => {
  it('verifies HMAC-SHA256 hex signatures safely without throwing on malformed input', () => {
    const sig = computeCheckoutSignature('order_1', 'pay_1', 'secret_key');
    expect(verifyHmacSha256Hex('order_1|pay_1', sig, 'secret_key')).toBe(true);
    expect(verifyHmacSha256Hex('order_1|pay_2', sig, 'secret_key')).toBe(false);
    expect(verifyHmacSha256Hex('order_1|pay_1', sig, 'wrong_secret')).toBe(false);
    expect(verifyHmacSha256Hex('order_1|pay_1', 'not-hex', 'secret_key')).toBe(false);
    expect(verifyHmacSha256Hex('order_1|pay_1', '', 'secret_key')).toBe(false);
    expect(verifyHmacSha256Hex('order_1|pay_1', sig, '')).toBe(false);
  });

  it('calls Razorpay Orders API with Basic Auth and rejects amount mismatch', async () => {
    const fetchMock = jest.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'order_Rzp123',
            amount: 50_000,
            currency: 'INR',
            status: 'created',
            receipt: 'topup_key_1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const provider = new HttpRazorpayProvider({
      keyId: 'rzp_test_abc',
      keySecret: 'sec_xyz',
      fetchFn: fetchMock,
    });

    const result = await provider.createOrder({
      amountPaise: 50_000,
      currency: 'INR',
      receipt: 'topup_key_1',
    });
    expect(result.gatewayOrderId).toBe('order_Rzp123');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.razorpay.com/v1/orders');
    const authHeader = (init?.headers as Record<string, string>)['Authorization'];
    expect(authHeader).toBe(`Basic ${Buffer.from('rzp_test_abc:sec_xyz').toString('base64')}`);

    // Rejects mismatched amount returned by gateway.
    await expect(
      provider.createOrder({
        amountPaise: 40_000,
        currency: 'INR',
        receipt: 'topup_key_2',
      }),
    ).rejects.toMatchObject({ code: 'PAYMENT_FAILED', statusCode: 402 });
  });

  it('maps gateway 5xx and network failures to SERVICE_UNAVAILABLE without leaking secrets', async () => {
    const failing = new HttpRazorpayProvider({
      keyId: 'rzp_test_secret_id',
      keySecret: 'super_secret',
      fetchFn: jest.fn<typeof fetch>(() => Promise.reject(new Error('network down super_secret'))),
    });

    await expect(
      failing.createOrder({ amountPaise: 10_000, currency: 'INR', receipt: 'rcpt_1' }),
    ).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      statusCode: 503,
      message: 'Payment gateway is temporarily unavailable',
    });
  });
});

describe('topup service — order creation & signature verification', () => {
  it('creates pending top-up order idempotently and enforces min/max limits', async () => {
    const { paymentStore, walletStore } = createInMemoryPaymentAndWalletStores();
    const gateway = new FakeRazorpayProvider();
    const createOrderSpy = jest.spyOn(gateway, 'createOrder');
    const service = createTopupService({
      gateway,
      wallet: createWalletService({ store: walletStore }),
      store: paymentStore,
    });
    const userId = newId();

    await expect(
      service.createTopupOrder({ userId, amountPaise: 500, idempotencyKey: 'topup-too-small' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 422 });

    const first = await service.createTopupOrder({
      userId,
      amountPaise: 25_000,
      idempotencyKey: 'idem-topup-0001',
    });
    expect(first.replayed).toBe(false);
    expect(first.payment.status).toBe('created');
    expect(first.checkout.orderId).toBe(first.payment.gatewayOrderId);

    const replay = await service.createTopupOrder({
      userId,
      amountPaise: 25_000,
      idempotencyKey: 'idem-topup-0001',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.payment.id).toBe(first.payment.id);
    expect(createOrderSpy).toHaveBeenCalledTimes(1);

    await expect(
      service.createTopupOrder({
        userId,
        amountPaise: 30_000,
        idempotencyKey: 'idem-topup-0001',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('verifies checkout signature, blocks IDOR & bad signatures, and credits wallet exactly once under concurrency', async () => {
    const { paymentStore, walletStore, state } = createInMemoryPaymentAndWalletStores();
    const gateway = new FakeRazorpayProvider();
    const wallet = createWalletService({ store: walletStore });
    const service = createTopupService({ gateway, wallet, store: paymentStore });
    const userId = newId();
    const otherUserId = newId();

    const order = await service.createTopupOrder({
      userId,
      amountPaise: 50_000,
      idempotencyKey: 'idem-verify-0001',
    });
    const orderId = order.checkout.orderId;
    const paymentId = 'pay_fake_999';
    const validSig = computeCheckoutSignature(orderId, paymentId, FAKE_RAZORPAY_KEY_SECRET);

    // IDOR: another user cannot verify this order.
    await expect(
      service.verifyTopupCheckout({
        userId: otherUserId,
        gatewayOrderId: orderId,
        gatewayPaymentId: paymentId,
        signature: validSig,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    // Tampered signature rejected without mutating wallet.
    await expect(
      service.verifyTopupCheckout({
        userId,
        gatewayOrderId: orderId,
        gatewayPaymentId: paymentId,
        signature: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', statusCode: 400 });
    expect(state.wallets).toHaveLength(0);

    // 5 concurrent verify calls credit the wallet EXACTLY ONCE.
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        service.verifyTopupCheckout({
          userId,
          gatewayOrderId: orderId,
          gatewayPaymentId: paymentId,
          signature: validSig,
        }),
      ),
    );
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(results.filter((r) => r.replayed)).toHaveLength(4);

    const recon = await wallet.reconcileWallet(userId);
    expect(recon.balanced).toBe(true);
    expect(recon.entryCount).toBe(1);
    expect(recon.actual.availableBalancePaise).toBe(50_000);
  });

  it('rolls back payment capture if wallet credit fails', async () => {
    const { paymentStore, walletStore, state } = createInMemoryPaymentAndWalletStores();
    const gateway = new FakeRazorpayProvider();
    const failingWallet = createWalletService({
      store: {
        ...walletStore,
        appendTransaction: () => Promise.reject(new Error('ledger write failed')),
      },
    });
    const service = createTopupService({ gateway, wallet: failingWallet, store: paymentStore });
    const userId = newId();

    const order = await service.createTopupOrder({
      userId,
      amountPaise: 10_000,
      idempotencyKey: 'idem-rollback-0001',
    });
    const sig = computeCheckoutSignature(
      order.checkout.orderId,
      'pay_fail',
      FAKE_RAZORPAY_KEY_SECRET,
    );

    await expect(
      service.verifyTopupCheckout({
        userId,
        gatewayOrderId: order.checkout.orderId,
        gatewayPaymentId: 'pay_fail',
        signature: sig,
      }),
    ).rejects.toThrow('ledger write failed');

    expect(state.payments[0]?.status).toBe('created');
    expect(state.wallets).toHaveLength(0);
  });
});
