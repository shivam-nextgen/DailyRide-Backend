import { jest } from '@jest/globals';
import pino from 'pino';
import { paise } from '../../../src/utils/money.js';
import {
  createReconciliationRunner,
  DEFAULT_STUCK_PAYOUT_THRESHOLD_MS,
  type ReconciliationReport,
} from '../../../src/modules/reconciliation/reconciliation.service.js';

describe('Reconciliation jobs & discrepancy alerting (H03)', () => {
  const now = new Date('2026-12-22T12:00:00.000Z');

  it('reports balanced and does not alert when all 5 domains reconcile cleanly', async () => {
    const onAlert = jest.fn(() => Promise.resolve());
    const runner = createReconciliationRunner({
      clock: () => now,
      logger: pino({ level: 'silent' }),
      onAlert,
      sources: {
        loadWallets: () =>
          Promise.resolve([
            {
              walletId: 'w-1',
              balances: {
                availableBalancePaise: paise(7000),
                heldBalancePaise: paise(3000),
                lifetimeCreditPaise: paise(10000),
                lifetimeDebitPaise: paise(0),
              },
              entries: [
                {
                  id: 'e-1',
                  idempotencyKey: 'topup:p-1',
                  type: 'credit',
                  amountPaise: 10000,
                  availableAfterPaise: 10000,
                  heldAfterPaise: 0,
                },
                {
                  id: 'e-2',
                  idempotencyKey: 'hold:b-1',
                  type: 'hold',
                  amountPaise: 3000,
                  availableAfterPaise: 7000,
                  heldAfterPaise: 3000,
                },
              ],
            },
          ]),
        loadHolds: () =>
          Promise.resolve({
            holds: [
              {
                holdId: 'h-1',
                walletId: 'w-1',
                status: 'active',
                estimatedFarePaise: 3000,
                releasedPaise: 0,
                settledFarePaise: 0,
              },
            ],
            walletTotals: [{ walletId: 'w-1', heldBalancePaise: 3000 }],
          }),
        loadCapacity: () =>
          Promise.resolve({
            bins: [{ rideId: 'r-1', segmentIndex: 0, totalSeats: 3, availableSeats: 2 }],
            reservations: [
              {
                reservationId: 'res-1',
                rideId: 'r-1',
                status: 'confirmed',
                seats: 1,
                segmentIndexes: [0],
              },
            ],
          }),
        loadCapturedPayments: () =>
          Promise.resolve([
            {
              paymentId: 'p-1',
              amountPaise: 10000,
              ledgerCreditAmountPaise: 10000,
              ledgerMatchCount: 1,
            },
          ]),
        loadPayouts: () =>
          Promise.resolve([
            {
              payoutId: 'po-1',
              status: 'paid',
              amountPaise: 50000,
              updatedAt: now,
              ledgerDebitAmountPaise: 50000,
              ledgerMatchCount: 1,
            },
          ]),
      },
    });

    const report = await runner.runAll('rec-clean');
    expect(report.balanced).toBe(true);
    expect(report.totalDiscrepancies).toBe(0);
    expect(report.summaries).toHaveLength(5);
    expect(onAlert).not.toHaveBeenCalled();
  });

  it('detects discrepancies across all 5 domains and emits an alert report', async () => {
    const alerted: ReconciliationReport[] = [];
    const runner = createReconciliationRunner({
      clock: () => now,
      logger: pino({ level: 'silent' }),
      onAlert: (report) => {
        alerted.push(report);
        return Promise.resolve();
      },
      sources: {
        loadWallets: () =>
          Promise.resolve([
            {
              walletId: 'w-bad',
              balances: {
                availableBalancePaise: paise(9999),
                heldBalancePaise: paise(0),
                lifetimeCreditPaise: paise(5000),
                lifetimeDebitPaise: paise(0),
              },
              entries: [
                {
                  id: 'e-1',
                  idempotencyKey: 'topup:p-x',
                  type: 'credit',
                  amountPaise: 5000,
                  availableAfterPaise: 5000,
                  heldAfterPaise: 0,
                },
              ],
            },
          ]),
        loadHolds: () =>
          Promise.resolve({
            holds: [
              {
                holdId: 'h-over',
                walletId: 'w-1',
                status: 'settled',
                estimatedFarePaise: 1000,
                releasedPaise: 600,
                settledFarePaise: 500,
              },
            ],
            walletTotals: [{ walletId: 'w-1', heldBalancePaise: 200 }],
          }),
        loadCapacity: () =>
          Promise.resolve({
            bins: [{ rideId: 'r-1', segmentIndex: 1, totalSeats: 3, availableSeats: 2 }],
            reservations: [
              {
                reservationId: 'res-a',
                rideId: 'r-1',
                status: 'confirmed',
                seats: 2,
                segmentIndexes: [1],
              },
            ],
          }),
        loadCapturedPayments: () =>
          Promise.resolve([
            {
              paymentId: 'p-missing',
              amountPaise: 25000,
              ledgerCreditAmountPaise: null,
              ledgerMatchCount: 0,
            },
            {
              paymentId: 'p-dup',
              amountPaise: 10000,
              ledgerCreditAmountPaise: 10000,
              ledgerMatchCount: 2,
            },
          ]),
        loadPayouts: () =>
          Promise.resolve([
            {
              payoutId: 'po-stuck',
              status: 'processing',
              amountPaise: 40000,
              updatedAt: new Date(now.getTime() - DEFAULT_STUCK_PAYOUT_THRESHOLD_MS - 60_000),
              ledgerDebitAmountPaise: null,
              ledgerMatchCount: 0,
            },
            {
              payoutId: 'po-mismatch',
              status: 'paid',
              amountPaise: 40000,
              updatedAt: now,
              ledgerDebitAmountPaise: 39000,
              ledgerMatchCount: 1,
            },
          ]),
      },
    });

    const report = await runner.runAll('rec-dirty');
    expect(report.balanced).toBe(false);
    expect(alerted).toHaveLength(1);

    const codes = new Set(report.discrepancies.map((d) => d.code));
    expect(codes.has('WALLET_LEDGER_MISMATCH')).toBe(true);
    expect(codes.has('HOLD_OVER_CONSUMED')).toBe(true);
    expect(codes.has('WALLET_HELD_BUCKET_MISMATCH')).toBe(true);
    expect(codes.has('CAPACITY_RESERVATION_MISMATCH')).toBe(true);
    expect(codes.has('CAPTURED_PAYMENT_MISSING_CREDIT')).toBe(true);
    expect(codes.has('CAPTURED_PAYMENT_DUPLICATE_CREDIT')).toBe(true);
    expect(codes.has('PAYOUT_STUCK_PROCESSING')).toBe(true);
    expect(codes.has('PAID_PAYOUT_AMOUNT_MISMATCH')).toBe(true);
  });
});
