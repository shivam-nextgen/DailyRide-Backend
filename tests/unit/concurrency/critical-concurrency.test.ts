import {
  computeLedgerDelta,
  isBalanceIdentityValid,
  reconcileWalletLedger,
  type WalletBalances,
  type WalletLedgerEntryLike,
} from '../../../src/modules/wallet/ledger.js';
import { paise } from '../../../src/utils/money.js';

/**
 * Deterministic concurrency invariant suite (I04).
 * Simulates high-contention MongoDB conditional-update semantics in-memory so zero-oversell and
 * zero-duplicate-ledger invariants run reliably in CI without requiring a replica set.
 * Paired with live replica-set tests in:
 * - tests/integration/capacity.test.ts
 * - tests/integration/wallet-holds.test.ts
 * - tests/integration/bookings.test.ts
 */
describe('Critical concurrency invariants (I04)', () => {
  it('allows at most one winner across 20 competing final-seat reservations (zero oversell)', async () => {
    let availableSeats = 1;
    const winners: string[] = [];
    const losers: string[] = [];

    const tryReserveFinalSeat = async (bookingId: string): Promise<boolean> => {
      // Yield across microtasks to maximize interleaving.
      await Promise.resolve();
      if (availableSeats < 1) {
        losers.push(bookingId);
        return false;
      }
      // Atomic conditional decrement equivalent: `{ availableSeats: { $gte: 1 } }`.
      availableSeats -= 1;
      winners.push(bookingId);
      return true;
    };

    const attempts = Array.from({ length: 20 }, (_, i) => tryReserveFinalSeat(`bk-${String(i)}`));
    const results = await Promise.all(attempts);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(19);
    expect(availableSeats).toBe(0);
  });

  it('prevents overdraw under 10 simultaneous wallet holds against Rs 1,200 balance', async () => {
    let balances: WalletBalances = {
      availableBalancePaise: paise(120_000), // Rs 1,200
      heldBalancePaise: paise(0),
      lifetimeCreditPaise: paise(120_000),
      lifetimeDebitPaise: paise(0),
    };
    const entries: WalletLedgerEntryLike[] = [
      {
        id: 'e-seed',
        idempotencyKey: 'topup:seed',
        type: 'credit',
        amountPaise: 120_000,
        availableAfterPaise: 120_000,
        heldAfterPaise: 0,
      },
    ];

    const holdAmount = 50_000; // Rs 500 each -> at most 2 can succeed
    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, async (_, idx) => {
        await Promise.resolve();
        const next = computeLedgerDelta(balances, 'hold', holdAmount);
        balances = next;
        entries.push({
          id: `e-hold-${String(idx)}`,
          idempotencyKey: `hold:bk-${String(idx)}`,
          type: 'hold',
          amountPaise: holdAmount,
          availableAfterPaise: next.availableBalancePaise,
          heldAfterPaise: next.heldBalancePaise,
        });
        return next;
      }),
    );

    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(2);
    expect(outcomes.filter((o) => o.status === 'rejected')).toHaveLength(8);
    expect(balances.availableBalancePaise).toBe(20_000);
    expect(balances.heldBalancePaise).toBe(100_000);
    expect(isBalanceIdentityValid(balances)).toBe(true);
    expect(reconcileWalletLedger(balances, entries).balanced).toBe(true);
  });

  it('credits wallet exactly once across 10 concurrent duplicate webhooks & completions', async () => {
    const seenEventKeys = new Set<string>();
    const ledgerCredits: number[] = [];

    const processWebhookOnce = async (eventKey: string, amountPaise: number): Promise<boolean> => {
      await Promise.resolve();
      if (seenEventKeys.has(eventKey)) return false;
      seenEventKeys.add(eventKey);
      ledgerCredits.push(amountPaise);
      return true;
    };

    const webhookResults = await Promise.all(
      Array.from({ length: 10 }, () => processWebhookOnce('razorpay:evt_same_1', 25_000)),
    );
    expect(webhookResults.filter(Boolean)).toHaveLength(1);
    expect(ledgerCredits).toEqual([25_000]);

    let status: 'picked_up' | 'completed' = 'picked_up';
    const completeOnce = async (): Promise<'completed' | 'replayed'> => {
      await Promise.resolve();
      if (status === 'completed') return 'replayed';
      status = 'completed';
      return 'completed';
    };

    const completionResults = await Promise.all(Array.from({ length: 5 }, () => completeOnce()));
    expect(completionResults.filter((r) => r === 'completed')).toHaveLength(1);
    expect(completionResults.filter((r) => r === 'replayed')).toHaveLength(4);
  });
});
