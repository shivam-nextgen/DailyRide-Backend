import {
  calculateSegmentFareQuote,
  SEGMENT_PRICING_VERSION,
} from '../../../src/modules/rides/fare-quote.js';
import { fixedClock } from '../../../src/utils/date.js';

describe('calculateSegmentFareQuote (table-driven)', () => {
  const clock = fixedClock('2030-06-01T10:00:00Z');

  it.each([
    {
      name: 'full route, 1 seat, 5% commission',
      fullPrice: 10_000,
      canonical: 10_000,
      segment: 10_000,
      seats: 1,
      minFare: 2_000,
      bps: 500,
      expectedRaw: 10_000,
      expectedFare: 10_000,
      expectedMinApplied: false,
      expectedCommission: 500,
      expectedEarning: 9_500,
    },
    {
      name: 'half route, 2 seats, 5% commission',
      fullPrice: 10_000,
      canonical: 12_000,
      segment: 6_000,
      seats: 2,
      minFare: 2_000,
      bps: 500,
      expectedRaw: 10_000,
      expectedFare: 10_000,
      expectedMinApplied: false,
      expectedCommission: 500,
      expectedEarning: 9_500,
    },
    {
      name: 'short segment hits minimum fare per seat (1 seat)',
      fullPrice: 10_000,
      canonical: 20_000,
      segment: 1_000,
      seats: 1,
      minFare: 2_000,
      bps: 500,
      expectedRaw: 500,
      expectedFare: 2_000,
      expectedMinApplied: true,
      expectedCommission: 100,
      expectedEarning: 1_900,
    },
    {
      name: 'short segment hits minimum fare per seat (3 seats)',
      fullPrice: 10_000,
      canonical: 20_000,
      segment: 1_000,
      seats: 3,
      minFare: 2_000,
      bps: 500,
      expectedRaw: 1_500,
      expectedFare: 6_000,
      expectedMinApplied: true,
      expectedCommission: 300,
      expectedEarning: 5_700,
    },
    {
      name: 'exact half-up rounding on raw segment fare (100 * 1 / 200 -> 1 paisa, min 0)',
      fullPrice: 100,
      canonical: 200,
      segment: 1,
      seats: 1,
      minFare: 0,
      bps: 500,
      expectedRaw: 1,
      expectedFare: 1,
      expectedMinApplied: false,
      expectedCommission: 0,
      expectedEarning: 1,
    },
    {
      name: 'exact half-up rounding on commission (10 * 500 / 10000 = 0.5 -> 1 paisa)',
      fullPrice: 10,
      canonical: 1_000,
      segment: 1_000,
      seats: 1,
      minFare: 0,
      bps: 500,
      expectedRaw: 10,
      expectedFare: 10,
      expectedMinApplied: false,
      expectedCommission: 1,
      expectedEarning: 9,
    },
    {
      name: '0% commission gives 100% to driver',
      fullPrice: 7_500,
      canonical: 15_000,
      segment: 5_000,
      seats: 1,
      minFare: 2_000,
      bps: 0,
      expectedRaw: 2_500,
      expectedFare: 2_500,
      expectedMinApplied: false,
      expectedCommission: 0,
      expectedEarning: 2_500,
    },
    {
      name: 'non-terminating fraction (1/3 of 9999 paise) stays exact with zero float drift',
      fullPrice: 9_999,
      canonical: 3_000,
      segment: 1_000,
      seats: 1,
      minFare: 0,
      bps: 750, // 7.5%
      expectedRaw: 3_333,
      expectedFare: 3_333,
      expectedMinApplied: false,
      expectedCommission: 250, // round(3333 * 750 / 10000) = round(249.975) = 250
      expectedEarning: 3_083,
    },
  ])('$name', (row) => {
    const quote = calculateSegmentFareQuote({
      fullRoutePricePerSeatPaise: row.fullPrice,
      canonicalDistanceMeters: row.canonical,
      segmentDistanceMeters: row.segment,
      seats: row.seats,
      minimumFarePerSeatPaise: row.minFare,
      commissionBasisPoints: row.bps,
      currency: 'INR',
      cityConfigVersion: 4,
      clock,
    });

    expect(quote.rawFarePaise).toBe(row.expectedRaw);
    expect(quote.farePaise).toBe(row.expectedFare);
    expect(quote.totalPassengerPayablePaise).toBe(row.expectedFare);
    expect(quote.minimumFareApplied).toBe(row.expectedMinApplied);
    expect(quote.commissionPaise).toBe(row.expectedCommission);
    expect(quote.taxPaise).toBe(0);
    expect(quote.driverEarningPaise).toBe(row.expectedEarning);
    // Exact conservation invariant: passenger pays === commission + tax + driver earning.
    expect(quote.commissionPaise + quote.taxPaise + quote.driverEarningPaise).toBe(
      quote.totalPassengerPayablePaise,
    );
    expect(quote.pricingVersion).toBe(SEGMENT_PRICING_VERSION);
    expect(quote.cityConfigVersion).toBe(4);
    expect(quote.calculatedAt).toEqual(clock.now());
  });

  it('rejects invalid distances, seats, floats, negatives, and out-of-range commission', () => {
    const valid = {
      fullRoutePricePerSeatPaise: 10_000,
      canonicalDistanceMeters: 10_000,
      segmentDistanceMeters: 5_000,
      seats: 1,
      minimumFarePerSeatPaise: 2_000,
      commissionBasisPoints: 500,
      currency: 'INR' as const,
      cityConfigVersion: 1,
      clock,
    };

    expect(() => calculateSegmentFareQuote({ ...valid, segmentDistanceMeters: 10_001 })).toThrow(
      RangeError,
    );
    expect(() => calculateSegmentFareQuote({ ...valid, segmentDistanceMeters: 0 })).toThrow(
      RangeError,
    );
    expect(() => calculateSegmentFareQuote({ ...valid, canonicalDistanceMeters: 0 })).toThrow(
      RangeError,
    );
    expect(() => calculateSegmentFareQuote({ ...valid, fullRoutePricePerSeatPaise: 99.5 })).toThrow(
      RangeError,
    );
    expect(() => calculateSegmentFareQuote({ ...valid, seats: 0 })).toThrow(RangeError);
    expect(() => calculateSegmentFareQuote({ ...valid, commissionBasisPoints: 10_001 })).toThrow(
      RangeError,
    );
  });
});
