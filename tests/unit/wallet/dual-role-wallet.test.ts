import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import type {
  WalletDocument,
  WalletTransactionDocument,
} from '../../../src/modules/wallet/wallet.model.js';
import {
  createWalletService,
  type WalletLedgerStore,
} from '../../../src/modules/wallet/wallet.service.js';

describe('D4: separate passenger & driver wallets per single account (Wallet A)', () => {
  it('keeps passenger spending wallet and driver earnings wallet completely isolated for the same userId', async () => {
    const userId = new Types.ObjectId().toHexString();
    const wallets: WalletDocument[] = [];
    const txs: WalletTransactionDocument[] = [];

    const store: WalletLedgerStore = {
      runInTransaction: (work) => work({} as ClientSession),
      findWalletByUserId: (id, _session, ownerRole) => {
        const match = wallets.find(
          (w) =>
            w.userId.toHexString() === id && (ownerRole === undefined || w.ownerRole === ownerRole),
        );
        return Promise.resolve(match ?? null);
      },
      createWallet: ({ userId: id, ownerRole }) => {
        const doc: WalletDocument = {
          _id: new Types.ObjectId(),
          userId: new Types.ObjectId(id),
          ownerRole,
          currency: 'INR',
          availableBalancePaise: 0,
          heldBalancePaise: 0,
          lifetimeCreditPaise: 0,
          lifetimeDebitPaise: 0,
          status: 'active',
          createdAt: new Date('2030-01-01T00:00:00.000Z'),
          updatedAt: new Date('2030-01-01T00:00:00.000Z'),
        };
        wallets.push(doc);
        return Promise.resolve(doc);
      },
      applyBalanceDelta: ({ walletId, type, amountPaise }) => {
        const w = wallets.find((item) => item._id.toHexString() === walletId);
        if (!w) return Promise.resolve(null);
        if (type === 'credit') {
          w.availableBalancePaise += amountPaise;
          w.lifetimeCreditPaise += amountPaise;
        }
        return Promise.resolve({ ...w });
      },
      findTransactionByIdempotencyKey: (key) =>
        Promise.resolve(txs.find((t) => t.idempotencyKey === key) ?? null),
      appendTransaction: (input) => {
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
          createdAt: new Date('2030-01-01T00:00:00.000Z'),
        };
        txs.push(doc);
        return Promise.resolve(doc);
      },
      listTransactions: () => Promise.resolve([...txs]),
      listTransactionsForReconciliation: ({ walletId }) =>
        Promise.resolve(txs.filter((t) => t.walletId.toHexString() === walletId)),
    };

    const service = createWalletService({ store });

    const passengerTopup = await service.recordLedgerEntry({
      userId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 50_000,
      referenceType: 'payment',
      referenceId: new Types.ObjectId().toHexString(),
      idempotencyKey: 'topup-passenger-1',
    });

    const driverEarning = await service.recordLedgerEntry({
      userId,
      ownerRole: 'driver',
      type: 'credit',
      source: 'ride_earning',
      amountPaise: 120_000,
      referenceType: 'booking',
      referenceId: new Types.ObjectId().toHexString(),
      idempotencyKey: 'earning-driver-1',
    });

    expect(wallets).toHaveLength(2);
    expect(passengerTopup.wallet.id).not.toBe(driverEarning.wallet.id);
    expect((await service.getWallet(userId, undefined, 'passenger'))?.availableBalancePaise).toBe(
      50_000,
    );
    expect((await service.getWallet(userId, undefined, 'driver'))?.availableBalancePaise).toBe(
      120_000,
    );
  });
});
