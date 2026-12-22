import mongoose, { Types } from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { AppError } from '../../src/errors/app-error.js';
import { WalletHoldModel } from '../../src/modules/wallet/wallet-hold.model.js';
import { createWalletHoldService } from '../../src/modules/wallet/wallet-hold.service.js';
import { createWalletService } from '../../src/modules/wallet/wallet.service.js';
import { useTestDatabase } from '../support/database.js';

useTestDatabase();

const newId = () => new Types.ObjectId().toHexString();

describe('wallet holds — MongoDB replica-set concurrency', () => {
  beforeAll(async () => {
    await applyIndexMigrations(mongoose.connection.db!);
  }, 120_000);

  it('prevents concurrent holds from overdrawing available wallet balance', async () => {
    const wallet = createWalletService();
    const holds = createWalletHoldService({ wallet });
    const passengerId = newId();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 15_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'int:topup:race',
    });

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        holds.placeHold({
          passengerId,
          bookingId: newId(),
          estimatedFarePaise: 10_000,
        }),
      ),
    );

    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    const rejected = attempts.filter((a) => a.status === 'rejected');
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(AppError);
      expect((r.reason as AppError).code).toBe('INSUFFICIENT_WALLET_BALANCE');
    }

    expect(
      await WalletHoldModel.countDocuments({ passengerId: new Types.ObjectId(passengerId) }),
    ).toBe(1);
    const recon = await wallet.reconcileWallet(passengerId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(5_000);
    expect(recon.actual.heldBalancePaise).toBe(10_000);
  });

  it('releases a hold exactly once under concurrent duplicate release calls', async () => {
    const wallet = createWalletService();
    const holds = createWalletHoldService({ wallet });
    const passengerId = newId();
    const bookingId = newId();

    await wallet.recordLedgerEntry({
      userId: passengerId,
      ownerRole: 'passenger',
      type: 'credit',
      source: 'razorpay_topup',
      amountPaise: 10_000,
      referenceType: 'payment',
      referenceId: newId(),
      idempotencyKey: 'int:topup:dup-release',
    });

    await holds.placeHold({ passengerId, bookingId, estimatedFarePaise: 10_000 });

    const results = await Promise.all([
      holds.releaseHold({ bookingId }),
      holds.releaseHold({ bookingId }),
      holds.releaseHold({ bookingId }),
    ]);

    expect(results.filter((r) => r.outcome === 'released')).toHaveLength(1);
    const recon = await wallet.reconcileWallet(passengerId);
    expect(recon.balanced).toBe(true);
    expect(recon.actual.availableBalancePaise).toBe(10_000);
    expect(recon.actual.heldBalancePaise).toBe(0);
  });
});
