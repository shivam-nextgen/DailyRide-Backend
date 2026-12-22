import { createHmac } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import type { OutboxEventDocument } from '../../../src/modules/payments/outbox-event.model.js';
import type { PaymentDocument } from '../../../src/modules/payments/payment.model.js';
import {
  createTopupService,
  type PaymentStore,
} from '../../../src/modules/payments/topup.service.js';
import type { WebhookEventDocument } from '../../../src/modules/payments/webhook-event.model.js';
import {
  createWebhookService,
  type WebhookStore,
} from '../../../src/modules/payments/webhook.service.js';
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
  FAKE_RAZORPAY_WEBHOOK_SECRET,
  FakeRazorpayProvider,
} from '../../../src/services/payments/razorpay-provider.js';
import { paise } from '../../../src/utils/money.js';

interface State {
  payments: PaymentDocument[];
  wallets: WalletDocument[];
  txs: WalletTransactionDocument[];
  webhooks: WebhookEventDocument[];
  outbox: OutboxEventDocument[];
}

function clone(s: State): State {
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
    webhooks: s.webhooks.map((e) => ({
      ...e,
      _id: new Types.ObjectId(e._id),
      payloadRedacted: { ...e.payloadRedacted },
      receivedAt: new Date(e.receivedAt),
      ...(e.processedAt ? { processedAt: new Date(e.processedAt) } : {}),
      createdAt: new Date(e.createdAt),
      updatedAt: new Date(e.updatedAt),
    })),
    outbox: s.outbox.map((o) => ({
      ...o,
      _id: new Types.ObjectId(o._id),
      payload: { ...o.payload },
      createdAt: new Date(o.createdAt),
      updatedAt: new Date(o.updatedAt),
    })),
  };
}

function createCombinedStores() {
  const state: State = { payments: [], wallets: [], txs: [], webhooks: [], outbox: [] };
  const sessions = new WeakMap<object, State>();
  let txQueue = Promise.resolve();
  let tick = 0;

  const active = (session?: ClientSession): State =>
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
      const fake = {} as ClientSession;
      const working = clone(state);
      sessions.set(fake, working);
      try {
        const result = await work(fake);
        state.payments = working.payments;
        state.wallets = working.wallets;
        state.txs = working.txs;
        state.webhooks = working.webhooks;
        state.outbox = working.outbox;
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
        ...(input.description === undefined ? {} : { description: input.description }),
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

  const paymentStore: PaymentStore = {
    runInTransaction,
    findByIdempotencyKey: (key, s) => {
      const found = active(s).payments.find((p) => p.idempotencyKey === key);
      return Promise.resolve(found ? { ...found } : null);
    },
    findOwnedByOrderId: (userId, orderId, s) => {
      const found = active(s).payments.find(
        (p) => p.userId.toHexString() === userId && p.gatewayOrderId === orderId,
      );
      return Promise.resolve(found ? { ...found } : null);
    },
    createPendingTopup: (input) => {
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

  const webhookStore: WebhookStore = {
    runInTransaction,
    findWebhookEvent: (provider, eventId, s) => {
      const found = active(s).webhooks.find(
        (e) => e.provider === provider && e.eventId === eventId,
      );
      return Promise.resolve(found ? { ...found } : null);
    },
    createWebhookEvent: (input) => {
      if (
        state.webhooks.some((e) => e.provider === input.provider && e.eventId === input.eventId)
      ) {
        return Promise.reject(Object.assign(new Error('dup event'), { code: 11000 }));
      }
      const now = nextDate();
      const doc: WebhookEventDocument = {
        _id: new Types.ObjectId(),
        provider: input.provider,
        eventId: input.eventId,
        eventType: input.eventType,
        payloadHash: input.payloadHash,
        payloadRedacted: input.payloadRedacted,
        receivedAt: input.receivedAt,
        processingStatus: 'received',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      };
      state.webhooks.push(doc);
      return Promise.resolve({ ...doc });
    },
    updateWebhookStatus: ({
      eventDocId,
      processingStatus,
      processedAt,
      error,
      incrementAttempt,
      session,
    }) => {
      const e = active(session).webhooks.find((item) => item._id.toHexString() === eventDocId);
      if (e) {
        e.processingStatus = processingStatus;
        if (processedAt) e.processedAt = processedAt;
        if (error !== undefined) e.error = error;
        if (incrementAttempt) e.attempts += 1;
        e.updatedAt = nextDate();
      }
      return Promise.resolve();
    },
    findPaymentByOrderId: (orderId, s) => {
      const found = active(s).payments.find((p) => p.gatewayOrderId === orderId);
      return Promise.resolve(found ? { ...found } : null);
    },
    transitionPaymentStatus: ({
      paymentId,
      fromStatuses,
      toStatus,
      gatewayPaymentId,
      method,
      failureReason,
      session,
    }) => {
      const p = active(session).payments.find(
        (item) => item._id.toHexString() === paymentId && fromStatuses.includes(item.status),
      );
      if (!p) return Promise.resolve(null);
      p.status = toStatus;
      if (gatewayPaymentId) p.gatewayPaymentId = gatewayPaymentId;
      if (method) p.method = method;
      if (failureReason) p.failureReason = failureReason;
      p.updatedAt = nextDate();
      return Promise.resolve({ ...p });
    },
    insertOutboxEventIdempotent: (input, s) => {
      const target = active(s);
      if (target.outbox.some((o) => o.dedupeKey === input.dedupeKey)) {
        return Promise.resolve();
      }
      const now = nextDate();
      target.outbox.push({
        _id: new Types.ObjectId(),
        ...input,
        status: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
      return Promise.resolve();
    },
  };

  return { state, walletStore, paymentStore, webhookStore };
}

function signWebhook(body: object, secret = FAKE_RAZORPAY_WEBHOOK_SECRET) {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
  const signature = createHmac('sha256', secret).update(rawBody).digest('hex');
  return { rawBody, signature };
}

const newId = () => new Types.ObjectId().toHexString();

describe('Razorpay webhook processing — dedupe, out-of-order, redaction & outbox', () => {
  it('rejects invalid signatures before parsing or mutating state', async () => {
    const { webhookStore, walletStore, state } = createCombinedStores();
    const service = createWebhookService({
      gateway: new FakeRazorpayProvider(),
      wallet: createWalletService({ store: walletStore }),
      store: webhookStore,
    });

    const { rawBody } = signWebhook({ event: 'payment.captured' }, 'wrong_secret');
    await expect(
      service.handleWebhook({ rawBody, signature: 'a'.repeat(64), eventIdHeader: 'evt_bad' }),
    ).rejects.toMatchObject({ code: 'SIGNATURE_INVALID', statusCode: 400 });
    expect(state.webhooks).toHaveLength(0);
    expect(state.wallets).toHaveLength(0);
  });

  it('captures payment once, writes transactional outbox event, deduplicates retries, and strips PII', async () => {
    const { webhookStore, paymentStore, walletStore, state } = createCombinedStores();
    const gateway = new FakeRazorpayProvider();
    const wallet = createWalletService({ store: walletStore });
    const topups = createTopupService({ gateway, wallet, store: paymentStore });
    const webhooks = createWebhookService({ gateway, wallet, store: webhookStore });
    const userId = newId();

    const order = await topups.createTopupOrder({
      userId,
      amountPaise: 40_000,
      idempotencyKey: 'idem-wh-0001',
    });

    const payload = {
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_1',
            order_id: order.checkout.orderId,
            amount: 40_000,
            currency: 'INR',
            status: 'captured',
            method: 'upi',
            email: 'sensitive@example.com',
            contact: '+919999999999',
            vpa: 'user@okaxis',
          },
        },
      },
    };
    const { rawBody, signature } = signWebhook(payload);

    const first = await webhooks.handleWebhook({ rawBody, signature, eventIdHeader: 'evt_1' });
    expect(first.outcome).toBe('processed');
    expect(state.payments[0]?.status).toBe('captured');
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]?.eventType).toBe('payment.captured');

    // PII fields must never be stored in payloadRedacted.
    expect(state.webhooks[0]?.payloadRedacted).not.toHaveProperty('email');
    expect(state.webhooks[0]?.payloadRedacted).not.toHaveProperty('contact');
    expect(state.webhooks[0]?.payloadRedacted).not.toHaveProperty('vpa');

    // Duplicate delivery returns `duplicate` cleanly without double-crediting.
    const dup = await webhooks.handleWebhook({ rawBody, signature, eventIdHeader: 'evt_1' });
    expect(dup.outcome).toBe('duplicate');

    // Different event type (`order.paid`) for same order still credits wallet & outbox ONCE.
    const orderPaid = signWebhook({
      event: 'order.paid',
      payload: {
        payment: {
          entity: {
            id: 'pay_wh_1',
            order_id: order.checkout.orderId,
            amount: 40_000,
            currency: 'INR',
          },
        },
      },
    });
    await webhooks.handleWebhook({ ...orderPaid, eventIdHeader: 'evt_2' });

    // Reusing evt_1 with a tampered body must fail with CONFLICT.
    const tampered = signWebhook({ event: 'payment.failed' });
    await expect(
      webhooks.handleWebhook({ ...tampered, eventIdHeader: 'evt_1' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    const recon = await wallet.reconcileWallet(userId);
    expect(recon.balanced).toBe(true);
    expect(recon.entryCount).toBe(1);
    expect(recon.actual.availableBalancePaise).toBe(40_000);
    expect(state.outbox).toHaveLength(1);
  });

  it('handles out-of-order deliveries and checkout-verify + webhook race safely', async () => {
    const { webhookStore, paymentStore, walletStore, state } = createCombinedStores();
    const gateway = new FakeRazorpayProvider();
    const wallet = createWalletService({ store: walletStore });
    const topups = createTopupService({ gateway, wallet, store: paymentStore });
    const webhooks = createWebhookService({ gateway, wallet, store: webhookStore });
    const userId = newId();

    const order = await topups.createTopupOrder({
      userId,
      amountPaise: 25_000,
      idempotencyKey: 'idem-wh-race-1',
    });
    const orderId = order.checkout.orderId;
    const payId = 'pay_race_1';

    // Delayed capture arrives alongside client checkout verify.
    const verifySig = computeCheckoutSignature(orderId, payId, FAKE_RAZORPAY_KEY_SECRET);
    const captureWh = signWebhook({
      event: 'payment.captured',
      payload: {
        payment: { entity: { id: payId, order_id: orderId, amount: 25_000, currency: 'INR' } },
      },
    });

    await Promise.all([
      topups.verifyTopupCheckout({
        userId,
        gatewayOrderId: orderId,
        gatewayPaymentId: payId,
        signature: verifySig,
      }),
      webhooks.handleWebhook({ ...captureWh, eventIdHeader: 'evt_race_cap' }),
    ]);

    // Out-of-order authorized and failed arrive AFTER capture -> MUST NOT downgrade!
    const authWh = signWebhook({
      event: 'payment.authorized',
      payload: { payment: { entity: { id: payId, order_id: orderId } } },
    });
    const failWh = signWebhook({
      event: 'payment.failed',
      payload: { payment: { entity: { id: 'pay_old_fail', order_id: orderId } } },
    });
    await webhooks.handleWebhook({ ...authWh, eventIdHeader: 'evt_late_auth' });
    await webhooks.handleWebhook({ ...failWh, eventIdHeader: 'evt_late_fail' });

    expect(state.payments[0]?.status).toBe('captured');
    const recon = await wallet.reconcileWallet(userId);
    expect(recon.balanced).toBe(true);
    expect(recon.entryCount).toBe(1);
    expect(recon.actual.availableBalancePaise).toBe(25_000);
  });

  it('retries previously failed event safely and ignores unknown orders', async () => {
    const { webhookStore, paymentStore, walletStore, state } = createCombinedStores();
    const gateway = new FakeRazorpayProvider();
    const wallet = createWalletService({ store: walletStore });
    const topups = createTopupService({ gateway, wallet, store: paymentStore });
    const userId = newId();

    const order = await topups.createTopupOrder({
      userId,
      amountPaise: 15_000,
      idempotencyKey: 'idem-wh-retry-1',
    });

    // Unknown order is ignored safely (prevents infinite Razorpay retries).
    const webhooksOk = createWebhookService({ gateway, wallet, store: webhookStore });
    const unknownWh = signWebhook({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: { id: 'pay_x', order_id: 'order_unknown', amount: 1000, currency: 'INR' },
        },
      },
    });
    const ignored = await webhooksOk.handleWebhook({ ...unknownWh, eventIdHeader: 'evt_unknown' });
    expect(ignored.outcome).toBe('ignored');

    // First attempt fails mid-transaction -> webhook marked failed, payment/wallet/outbox rolled back.
    const webhooksFail = createWebhookService({
      gateway,
      wallet: createWalletService({
        store: {
          ...walletStore,
          appendTransaction: () => Promise.reject(new Error('transient db glitch')),
        },
      }),
      store: webhookStore,
    });
    const capWh = signWebhook({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_retry_1',
            order_id: order.checkout.orderId,
            amount: 15_000,
            currency: 'INR',
          },
        },
      },
    });
    await expect(
      webhooksFail.handleWebhook({ ...capWh, eventIdHeader: 'evt_retry_1' }),
    ).rejects.toThrow('transient db glitch');
    expect(state.payments[0]?.status).toBe('created');
    expect(state.outbox).toHaveLength(0);
    expect(state.webhooks.find((e) => e.eventId === 'evt_retry_1')?.processingStatus).toBe(
      'failed',
    );

    // Retry of the exact same eventId succeeds and moves failed -> processed!
    const retried = await webhooksOk.handleWebhook({ ...capWh, eventIdHeader: 'evt_retry_1' });
    expect(retried.outcome).toBe('processed');
    expect(state.webhooks.find((e) => e.eventId === 'evt_retry_1')?.processingStatus).toBe(
      'processed',
    );
    expect((await wallet.reconcileWallet(userId)).actual.availableBalancePaise).toBe(15_000);
  });

  it('rejects amount mismatch without crediting wallet', async () => {
    const { webhookStore, paymentStore, walletStore, state } = createCombinedStores();
    const gateway = new FakeRazorpayProvider();
    const wallet = createWalletService({ store: walletStore });
    const topups = createTopupService({ gateway, wallet, store: paymentStore });
    const webhooks = createWebhookService({ gateway, wallet, store: webhookStore });
    const userId = newId();

    const order = await topups.createTopupOrder({
      userId,
      amountPaise: 20_000,
      idempotencyKey: 'idem-wh-mismatch',
    });
    const badAmt = signWebhook({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_mismatch',
            order_id: order.checkout.orderId,
            amount: 19_999,
            currency: 'INR',
          },
        },
      },
    });

    await expect(
      webhooks.handleWebhook({ ...badAmt, eventIdHeader: 'evt_mismatch' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
    expect(state.wallets).toHaveLength(0);
    expect(state.outbox).toHaveLength(0);
  });
});
