import {
  addPaise,
  applyBasisPoints,
  formatInr,
  isPaise,
  maxPaise,
  minPaise,
  mulDivRound,
  paise,
  paiseSchema,
  paiseToRupees,
  percentToBasisPoints,
  rupeesToPaise,
  subtractPaise,
  sumPaise,
} from '../../../src/utils/money.js';

describe('paise', () => {
  it.each([0, 1, 2000, Number.MAX_SAFE_INTEGER])('accepts %d', (value) => {
    expect(paise(value)).toBe(value);
    expect(isPaise(value)).toBe(true);
  });

  it.each([-1, 0.5, 1.0000001, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, 1e21])(
    'rejects %s',
    (value) => {
      expect(() => paise(value)).toThrow(RangeError);
      expect(isPaise(value)).toBe(false);
    },
  );

  it('rejects non-numbers', () => {
    expect(isPaise('100')).toBe(false);
    expect(isPaise(null)).toBe(false);
    expect(isPaise(10n)).toBe(false);
  });
});

describe('arithmetic', () => {
  it('adds, sums and compares', () => {
    expect(addPaise(paise(2000), paise(550))).toBe(2550);
    expect(sumPaise([])).toBe(0);
    expect(sumPaise([paise(1), paise(2), paise(3)])).toBe(6);
    expect(maxPaise(paise(5), paise(9))).toBe(9);
    expect(minPaise(paise(5), paise(9))).toBe(5);
  });

  it('does not suffer from floating-point drift', () => {
    // 0.1 + 0.2 !== 0.3 in floating point. Ten 10-paise amounts must sum to exactly 100.
    expect(sumPaise(Array.from({ length: 10 }, () => paise(10)))).toBe(100);
  });

  it('subtracts, and refuses to go negative', () => {
    expect(subtractPaise(paise(2000), paise(500))).toBe(1500);
    expect(subtractPaise(paise(500), paise(500))).toBe(0);
    expect(() => subtractPaise(paise(499), paise(500))).toThrow(/negative/);
  });

  it('throws on overflow instead of losing precision', () => {
    expect(() => addPaise(paise(Number.MAX_SAFE_INTEGER), paise(1))).toThrow(RangeError);
  });
});

describe('mulDivRound', () => {
  it.each([
    // value, multiplier, divisor, expected
    [100, 1, 2, 50],
    [101, 1, 2, 51], // 50.5 rounds half up
    [100, 1, 3, 33], // 33.33
    [200, 1, 3, 67], // 66.67
    [1, 1, 2, 1], // 0.5 rounds up
    [1, 1, 3, 0],
    [0, 7, 3, 0],
    [2000, 3, 4, 1500],
    [2000, 1, 7, 286], // 285.71
  ])('round(%d * %d / %d) = %d', (value, multiplier, divisor, expected) => {
    expect(mulDivRound(value, multiplier, divisor)).toBe(expected);
  });

  it('is exact for products beyond 2^53', () => {
    // 9e15 * 3 / 3 would lose precision with plain numbers.
    expect(mulDivRound(9_000_000_000_000_000, 3, 3)).toBe(9_000_000_000_000_000);
  });

  it('rejects invalid inputs', () => {
    expect(() => mulDivRound(1, 1, 0)).toThrow(/divisor/);
    expect(() => mulDivRound(-1, 1, 1)).toThrow(RangeError);
    expect(() => mulDivRound(1.5, 1, 1)).toThrow(RangeError);
    expect(() => mulDivRound(1, NaN, 1)).toThrow(RangeError);
  });

  it('throws when the result does not fit in a safe integer', () => {
    expect(() => mulDivRound(Number.MAX_SAFE_INTEGER, 2, 1)).toThrow(/safe integer/);
  });
});

describe('percentages', () => {
  it.each([
    [0, 0],
    [5, 500],
    [2.5, 250],
    [12.75, 1275],
    [100, 10000],
    [0.01, 1],
  ])('percentToBasisPoints(%s) = %d', (percent, expected) => {
    expect(percentToBasisPoints(percent)).toBe(expected);
  });

  it.each([-1, 100.01, 5.123, NaN, Infinity])('percentToBasisPoints rejects %s', (percent) => {
    expect(() => percentToBasisPoints(percent)).toThrow(RangeError);
  });

  it('applies the default 5% commission with half-up rounding', () => {
    const bps = percentToBasisPoints(5);
    expect(applyBasisPoints(paise(2000), bps)).toBe(100); // exact
    expect(applyBasisPoints(paise(2010), bps)).toBe(101); // 100.5 rounds up
    expect(applyBasisPoints(paise(2009), bps)).toBe(100); // 100.45 rounds down
    expect(applyBasisPoints(paise(1), bps)).toBe(0); // 0.05 rounds down
    expect(applyBasisPoints(paise(0), bps)).toBe(0);
  });

  it('handles the 0% and 100% boundaries', () => {
    expect(applyBasisPoints(paise(12345), 0)).toBe(0);
    expect(applyBasisPoints(paise(12345), 10_000)).toBe(12345);
  });

  it('rejects out-of-range basis points', () => {
    expect(() => applyBasisPoints(paise(100), -1)).toThrow(RangeError);
    expect(() => applyBasisPoints(paise(100), 10_001)).toThrow(RangeError);
    expect(() => applyBasisPoints(paise(100), 1.5)).toThrow(RangeError);
  });

  it('commission plus driver earning always equals the fare', () => {
    for (const fare of [2000, 2010, 2009, 3333, 99999, 1]) {
      const commission = applyBasisPoints(paise(fare), 500);
      expect(commission + subtractPaise(paise(fare), commission)).toBe(fare);
    }
  });
});

describe('rupees conversion', () => {
  it.each([
    ['0', 0],
    ['20', 2000],
    ['20.5', 2050],
    ['20.50', 2050],
    ['20.05', 2005],
    ['0.01', 1],
    ['0.10', 10],
    ['1234567.89', 123456789],
    ['00020', 2000],
  ])('rupeesToPaise(%s) = %d', (input, expected) => {
    expect(rupeesToPaise(input)).toBe(expected);
  });

  it.each([
    '',
    ' 20',
    '20 ',
    '-20',
    '+20',
    '20.',
    '.5',
    '20.505',
    '1,000',
    '1e3',
    'abc',
    '20.5.1',
    '٢٠',
  ])('rupeesToPaise rejects "%s"', (input) => {
    expect(() => rupeesToPaise(input)).toThrow(RangeError);
  });

  it('rejects amounts beyond the safe integer range', () => {
    expect(() => rupeesToPaise('99999999999999999999')).toThrow(/safe integer/);
  });

  it('formats paise as a plain rupee string', () => {
    expect(paiseToRupees(paise(0))).toBe('0.00');
    expect(paiseToRupees(paise(5))).toBe('0.05');
    expect(paiseToRupees(paise(2000))).toBe('20.00');
    expect(paiseToRupees(paise(2050))).toBe('20.50');
  });

  it('round-trips', () => {
    for (const value of [0, 1, 99, 100, 101, 2050, 123456789]) {
      expect(rupeesToPaise(paiseToRupees(paise(value)))).toBe(value);
    }
  });
});

describe('formatInr', () => {
  it.each([
    [0, '₹0.00'],
    [5, '₹0.05'],
    [2000, '₹20.00'],
    [99900, '₹999.00'],
    [100000, '₹1,000.00'],
    [12345600, '₹1,23,456.00'],
    [1000000000, '₹1,00,00,000.00'],
  ])('formatInr(%d) = %s', (value, expected) => {
    expect(formatInr(paise(value))).toBe(expected);
  });
});

describe('paiseSchema', () => {
  it('accepts integers and rejects everything else', () => {
    expect(paiseSchema.parse(2000)).toBe(2000);
    for (const bad of [-1, 20.5, '2000', null, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(paiseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
