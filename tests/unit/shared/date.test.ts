import {
  addDays,
  addHours,
  addMinutes,
  addSeconds,
  fixedClock,
  isPast,
  isWithin,
  isoDateTimeSchema,
  minutesBetween,
  parseIsoDateTime,
  startOfUtcDay,
  systemClock,
  toIsoUtc,
} from '../../../src/utils/date.js';

describe('parseIsoDateTime', () => {
  it.each([
    ['2026-12-19T06:30:00Z', '2026-12-19T06:30:00.000Z'],
    ['2026-12-19T06:30:00.123Z', '2026-12-19T06:30:00.123Z'],
    ['2026-12-19T12:00:00+05:30', '2026-12-19T06:30:00.000Z'],
    ['2026-12-19T00:00:00+05:30', '2026-12-18T18:30:00.000Z'],
    ['2026-12-19T00:00:00-08:00', '2026-12-19T08:00:00.000Z'],
    ['2024-02-29T23:59:59Z', '2024-02-29T23:59:59.000Z'], // leap day
  ])('parses %s', (input, expected) => {
    expect(parseIsoDateTime(input).toISOString()).toBe(expected);
  });

  it.each([
    '2026-12-19T06:30:00', // no offset: would depend on server timezone
    '2026-12-19',
    '2026-12-19 06:30:00Z',
    '2026-12-19T06:30Z',
    '2026-02-30T00:00:00Z', // impossible date
    '2026-02-29T00:00:00Z', // not a leap year
    '2026-13-01T00:00:00Z',
    '2026-12-19T24:00:00Z',
    '2026-12-19T06:60:00Z',
    '2026-12-19T06:30:00+25:00',
    '',
    'not a date',
    '1700000000000',
  ])('rejects "%s"', (input) => {
    expect(() => parseIsoDateTime(input)).toThrow(RangeError);
  });

  it('gives the same instant regardless of the offset used to write it', () => {
    const a = parseIsoDateTime('2026-12-19T06:30:00Z');
    const b = parseIsoDateTime('2026-12-19T12:00:00+05:30');
    expect(a.getTime()).toBe(b.getTime());
  });
});

describe('toIsoUtc', () => {
  it('always renders UTC with a Z suffix', () => {
    expect(toIsoUtc(new Date(Date.UTC(2026, 11, 19, 6, 30)))).toBe('2026-12-19T06:30:00.000Z');
  });

  it('throws for an invalid Date', () => {
    expect(() => toIsoUtc(new Date('nope'))).toThrow(RangeError);
  });
});

describe('arithmetic', () => {
  const base = new Date('2026-12-19T06:30:00Z');

  it('adds units without mutating the input', () => {
    expect(addSeconds(base, 30).toISOString()).toBe('2026-12-19T06:30:30.000Z');
    expect(addMinutes(base, 45).toISOString()).toBe('2026-12-19T07:15:00.000Z');
    expect(addHours(base, 18).toISOString()).toBe('2026-12-20T00:30:00.000Z');
    expect(addDays(base, 1).toISOString()).toBe('2026-12-20T06:30:00.000Z');
    expect(base.toISOString()).toBe('2026-12-19T06:30:00.000Z');
  });

  it('subtracts with negative values', () => {
    expect(addMinutes(base, -30).toISOString()).toBe('2026-12-19T06:00:00.000Z');
    expect(addDays(base, -19).toISOString()).toBe('2026-11-30T06:30:00.000Z');
  });

  it('crosses month, year and leap-day boundaries', () => {
    expect(addDays(new Date('2026-12-31T23:00:00Z'), 1).toISOString()).toBe(
      '2027-01-01T23:00:00.000Z',
    );
    expect(addDays(new Date('2024-02-28T10:00:00Z'), 1).toISOString()).toBe(
      '2024-02-29T10:00:00.000Z',
    );
    expect(addDays(new Date('2026-02-28T10:00:00Z'), 1).toISOString()).toBe(
      '2026-03-01T10:00:00.000Z',
    );
  });

  it('a day is always 24 hours in UTC (no daylight-saving shift)', () => {
    expect(
      addDays(new Date('2026-03-29T00:00:00Z'), 1).getTime() -
        new Date('2026-03-29T00:00:00Z').getTime(),
    ).toBe(24 * 60 * 60 * 1000);
  });

  it('rejects results outside the representable range', () => {
    expect(() => addDays(new Date(8.64e15), 1)).toThrow(RangeError);
  });

  it('finds the start of the UTC day', () => {
    expect(startOfUtcDay(new Date('2026-12-19T23:59:59.999Z')).toISOString()).toBe(
      '2026-12-19T00:00:00.000Z',
    );
    expect(startOfUtcDay(new Date('2026-12-19T00:00:00.000Z')).toISOString()).toBe(
      '2026-12-19T00:00:00.000Z',
    );
  });

  it('counts whole minutes between instants, toward zero', () => {
    const from = new Date('2026-12-19T06:00:00Z');
    expect(minutesBetween(from, new Date('2026-12-19T06:00:59Z'))).toBe(0);
    expect(minutesBetween(from, new Date('2026-12-19T06:01:00Z'))).toBe(1);
    expect(minutesBetween(from, new Date('2026-12-19T07:30:30Z'))).toBe(90);
    expect(minutesBetween(new Date('2026-12-19T07:00:00Z'), from)).toBe(-60);
  });
});

describe('clock and comparisons', () => {
  const clock = fixedClock('2026-12-19T06:30:00Z');

  it('fixedClock always returns the same instant, as a fresh Date', () => {
    const first = clock.now();
    first.setUTCFullYear(1999);
    expect(clock.now().toISOString()).toBe('2026-12-19T06:30:00.000Z');
  });

  it('systemClock returns the current time', () => {
    expect(Math.abs(systemClock.now().getTime() - Date.now())).toBeLessThan(1000);
  });

  it('isPast is strict', () => {
    expect(isPast(new Date('2026-12-19T06:29:59.999Z'), clock)).toBe(true);
    expect(isPast(new Date('2026-12-19T06:30:00.000Z'), clock)).toBe(false);
    expect(isPast(new Date('2026-12-19T06:30:00.001Z'), clock)).toBe(false);
  });

  it('isWithin includes the start and excludes the end', () => {
    const from = new Date('2026-12-19T06:00:00Z');
    const to = new Date('2026-12-19T07:00:00Z');
    expect(isWithin(from, from, to)).toBe(true);
    expect(isWithin(new Date('2026-12-19T06:59:59.999Z'), from, to)).toBe(true);
    expect(isWithin(to, from, to)).toBe(false);
    expect(isWithin(new Date('2026-12-19T05:59:59.999Z'), from, to)).toBe(false);
  });
});

describe('isoDateTimeSchema', () => {
  it('parses a valid string to a Date', () => {
    const parsed = isoDateTimeSchema.parse('2026-12-19T12:00:00+05:30');
    expect(parsed).toBeInstanceOf(Date);
    expect(parsed.toISOString()).toBe('2026-12-19T06:30:00.000Z');
  });

  it('rejects offset-less, impossible and non-string values', () => {
    for (const bad of ['2026-12-19T06:30:00', '2026-02-30T00:00:00Z', 123, null, undefined]) {
      expect(isoDateTimeSchema.safeParse(bad).success).toBe(false);
    }
  });
});
