import {
  calculateCommissionSplit,
  DEFAULT_PLATFORM_COMMISSION_BASIS_POINTS,
  prepareLedgerAdjustment,
  reconcileSettlementAccounting,
  summarizePlatformAccounting,
} from '../../../src/modules/wallet/accounting.js';
import { computeLedgerDelta, zeroBalances } from '../../../src/modules/wallet/ledger.js';

describe('commission split rounding & conservation (F13)', () => {
  it.each([
    [10_000, 500, 0, 500, 0, 9_500],
    [10_000, 0, 0, 0, 0, 10_000],
    [10_000, 10_000, 0, 10_000, 0, 0],
    [1, 500, 0, 0, 0, 1],
    [10, 500, 0, 1, 0, 9], // 0.5 -> rounds half-up to 1 paisa
    [101, 250, 0, 3, 0, 98], // 2.525 -> 3 paise
    [999, 1_275, 0, 127, 0, 872], // 127.3725 -> 127 paise
    [1, 5_000, 5_000, 1, 0, 0], // dual half-up rounding clamped safely so driver is never -1
    [10_001, 3_333, 1_800, 3_333, 1_800, 4_868],
  ])(
    'gross=%i commBps=%i taxBps=%i -> comm=%i tax=%i driver=%i',
    (grossFarePaise, commissionBasisPoints, taxBasisPoints, comm, tax, driver) => {
      const split = calculateCommissionSplit({
        grossFarePaise,
        commissionBasisPoints,
        taxBasisPoints,
      });
      expect(split.commissionPaise).toBe(comm);
      expect(split.taxPaise).toBe(tax);
      expect(split.driverNetEarningPaise).toBe(driver);
      expect(split.commissionPaise + split.taxPaise + split.driverNetEarningPaise).toBe(
        grossFarePaise,
      );
    },
  );

  it('uses 5% default commission and rejects invalid basis points', () => {
    expect(DEFAULT_PLATFORM_COMMISSION_BASIS_POINTS).toBe(500);
    expect(calculateCommissionSplit({ grossFarePaise: 20_000 }).commissionPaise).toBe(1_000);
    expect(() =>
      calculateCommissionSplit({ grossFarePaise: 10_000, commissionBasisPoints: 10_001 }),
    ).toThrow(RangeError);
    expect(() =>
      calculateCommissionSplit({
        grossFarePaise: 10_000,
        commissionBasisPoints: 6_000,
        taxBasisPoints: 5_000,
      }),
    ).toThrow(RangeError);
  });
});

describe('platform accounting & three-way reconciliation (F13)', () => {
  it('reconciles balanced settlements exactly and detects missing/orphan/drifted entries', () => {
    const b1 = calculateCommissionSplit({ grossFarePaise: 10_000, commissionBasisPoints: 500 });
    const b2 = calculateCommissionSplit({ grossFarePaise: 15_555, commissionBasisPoints: 750 });
    const settledBookings = [
      {
        bookingId: 'b1',
        grossFarePaise: b1.grossFarePaise,
        commissionPaise: b1.commissionPaise,
        taxPaise: b1.taxPaise,
        driverNetEarningPaise: b1.driverNetEarningPaise,
      },
      {
        bookingId: 'b2',
        grossFarePaise: b2.grossFarePaise,
        commissionPaise: b2.commissionPaise,
        taxPaise: b2.taxPaise,
        driverNetEarningPaise: b2.driverNetEarningPaise,
      },
    ];

    const summary = summarizePlatformAccounting(settledBookings);
    expect(summary.balanced).toBe(true);
    expect(summary.grossFarePaise).toBe(25_555n);

    const balanced = reconcileSettlementAccounting({
      settledBookings,
      passengerSettlements: [
        { bookingId: 'b1', amountPaise: 10_000 },
        { bookingId: 'b2', amountPaise: 15_555 },
      ],
      driverEarnings: [
        { bookingId: 'b1', amountPaise: b1.driverNetEarningPaise },
        { bookingId: 'b2', amountPaise: b2.driverNetEarningPaise },
      ],
    });
    expect(balanced.balanced).toBe(true);
    expect(balanced.discrepancies).toEqual([]);

    const broken = reconcileSettlementAccounting({
      settledBookings,
      passengerSettlements: [
        { bookingId: 'b1', amountPaise: 10_000 },
        { bookingId: 'b2', amountPaise: 15_555 },
        { bookingId: 'orphan', amountPaise: 500 },
      ],
      driverEarnings: [
        { bookingId: 'b1', amountPaise: b1.driverNetEarningPaise },
        // b2 missing!
      ],
    });
    expect(broken.balanced).toBe(false);
    expect(broken.discrepancies.some((d) => d.includes('b2: driver credited'))).toBe(true);
    expect(broken.discrepancies.some((d) => d.includes('orphan'))).toBe(true);
  });
});

describe('wallet ledger adjustments (F13)', () => {
  it('validates reason and computes audited credit/debit adjustments without overdraw', () => {
    const funded = computeLedgerDelta(zeroBalances(), 'credit', 5_000);
    const creditAdj = prepareLedgerAdjustment({
      currentBalances: funded,
      direction: 'credit',
      amountPaise: 1_000,
      reason: 'Goodwill refund',
    });
    expect(creditAdj.nextBalances.availableBalancePaise).toBe(6_000);

    const debitAdj = prepareLedgerAdjustment({
      currentBalances: funded,
      direction: 'debit',
      amountPaise: 2_000,
      reason: 'Duplicate top-up reversal',
    });
    expect(debitAdj.nextBalances.availableBalancePaise).toBe(3_000);

    expect(() =>
      prepareLedgerAdjustment({
        currentBalances: funded,
        direction: 'debit',
        amountPaise: 6_000,
        reason: 'Too large',
      }),
    ).toThrow(/Insufficient available wallet balance/);

    expect(() =>
      prepareLedgerAdjustment({
        currentBalances: funded,
        direction: 'credit',
        amountPaise: 100,
        reason: 'x',
      }),
    ).toThrow(/Adjustment reason must be 3 to 500 characters/);
  });
});
