import {
  addCalendarDays,
  buildOccurrenceKey,
  calendarDayOfWeek,
  generateRecurringOccurrences,
  resolveLocalDateTimeToUtc,
  toLocalDateString,
} from '../../../src/modules/rides/recurrence.js';

describe('timezone and DST recurrence helpers', () => {
  it('converts Asia/Kolkata (IST, UTC+05:30) wall-clock time accurately', () => {
    const utc = resolveLocalDateTimeToUtc('2026-12-22', '09:00', 'Asia/Kolkata');
    expect(utc?.toISOString()).toBe('2026-12-22T03:30:00.000Z');
    expect(toLocalDateString(new Date('2026-12-22T20:00:00Z'), 'Asia/Kolkata')).toBe('2026-12-23');
  });

  it('skips non-existent spring-forward DST times cleanly (America/New_York)', () => {
    // US DST starts on 2026-03-08: 02:00 jumps directly to 03:00.
    expect(resolveLocalDateTimeToUtc('2026-03-08', '02:30', 'America/New_York')).toBeNull();
    // 03:30 exists in EDT (UTC-4).
    expect(
      resolveLocalDateTimeToUtc('2026-03-08', '03:30', 'America/New_York')?.toISOString(),
    ).toBe('2026-03-08T07:30:00.000Z');
  });

  it('picks the earlier occurrence deterministically on fall-back DST ambiguity', () => {
    // US DST ends on 2026-11-01: 01:30 occurs in EDT (05:30Z) and again in EST (06:30Z).
    expect(
      resolveLocalDateTimeToUtc('2026-11-01', '01:30', 'America/New_York')?.toISOString(),
    ).toBe('2026-11-01T05:30:00.000Z');
  });

  it('handles calendar arithmetic and day-of-week independently of server timezone', () => {
    expect(addCalendarDays('2026-12-30', 3)).toBe('2027-01-02');
    // 2026-12-22 is a Tuesday (2).
    expect(calendarDayOfWeek('2026-12-22')).toBe(2);
    expect(() => addCalendarDays('2026-02-30', 1)).toThrow(/Not a real calendar date/);
  });

  it('generates deterministic weekday occurrences with stable idempotency keys', () => {
    const list = generateRecurringOccurrences({
      templateId: 'tpl1',
      timezone: 'Asia/Kolkata',
      localTime: '08:30',
      daysOfWeek: [1, 3, 5], // Mon, Wed, Fri
      startDate: '2026-12-21', // Mon
      endDate: '2026-12-27', // Sun
      fromDate: '2026-12-21',
      toDate: '2026-12-31',
    });
    expect(list.map((o) => o.localDate)).toEqual(['2026-12-21', '2026-12-23', '2026-12-25']);
    expect(list[0]?.departureAt.toISOString()).toBe('2026-12-21T03:00:00.000Z');
    expect(list[0]?.occurrenceKey).toBe(buildOccurrenceKey('tpl1', '2026-12-21'));
  });
});
