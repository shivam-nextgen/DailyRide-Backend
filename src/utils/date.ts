import { z } from 'zod';

/**
 * All timestamps are stored and exchanged in UTC. These helpers do UTC arithmetic only.
 * City-local concepts (recurring ride times, display) use the city's timezone and are added
 * with the ride scheduling tasks; they must convert to and from UTC at the edge.
 */

/** Source of "now", so time-dependent logic can be tested without waiting. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock that always returns the same instant. For tests. */
export function fixedClock(at: Date | string): Clock {
  const instant = typeof at === 'string' ? parseIsoDateTime(at) : at;
  return { now: () => new Date(instant.getTime()) };
}

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,3})?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * Parses an ISO 8601 date-time that carries an explicit offset (`Z` or `+05:30`).
 * Strings without an offset are rejected because they would be read in the server's timezone.
 * Impossible dates such as 2026-02-30 are rejected rather than rolled over.
 */
export function parseIsoDateTime(value: string): Date {
  const match = ISO_DATE_TIME.exec(value);
  if (!match) throw new RangeError('Invalid ISO 8601 date-time: an explicit offset is required');

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError('Invalid ISO 8601 date-time');

  // Reject calendar roll-over (for example Feb 30), which Date would otherwise accept in some forms.
  const offset = match[7] ?? 'Z';
  const sign = offset.startsWith('-') ? -1 : 1;
  const offsetMinutes =
    offset === 'Z' ? 0 : sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
  const local = new Date(date.getTime() + offsetMinutes * 60_000);
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() + 1 !== month ||
    local.getUTCDate() !== day
  ) {
    throw new RangeError('Invalid ISO 8601 date-time: date does not exist');
  }
  return date;
}

/** Formats an instant as ISO 8601 in UTC with a trailing `Z`. Throws for an invalid Date. */
export function toIsoUtc(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new RangeError('Invalid Date');
  return date.toISOString();
}

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

function shift(date: Date, milliseconds: number): Date {
  const result = new Date(date.getTime() + milliseconds);
  if (Number.isNaN(result.getTime()))
    throw new RangeError('Date arithmetic produced an invalid date');
  return result;
}

export const addSeconds = (date: Date, seconds: number): Date =>
  shift(date, seconds * MS_PER_SECOND);
export const addMinutes = (date: Date, minutes: number): Date =>
  shift(date, minutes * MS_PER_MINUTE);
export const addHours = (date: Date, hours: number): Date => shift(date, hours * MS_PER_HOUR);
/** Adds 24-hour days in UTC. UTC has no daylight saving, so a "day" is always 24 hours. */
export const addDays = (date: Date, days: number): Date => shift(date, days * MS_PER_DAY);

/** Midnight (00:00:00.000) UTC of the day containing `date`. */
export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Whole minutes from `from` to `to`, rounded toward zero. Negative when `to` is earlier. */
export function minutesBetween(from: Date, to: Date): number {
  return Math.trunc((to.getTime() - from.getTime()) / MS_PER_MINUTE);
}

/** True when `date` is strictly earlier than the clock's current time. */
export function isPast(date: Date, clock: Clock = systemClock): boolean {
  return date.getTime() < clock.now().getTime();
}

/** True when `date` is at or after `from` and strictly before `to`. */
export function isWithin(date: Date, from: Date, to: Date): boolean {
  return date.getTime() >= from.getTime() && date.getTime() < to.getTime();
}

/** Zod schema for date-time fields: an ISO 8601 string with offset, parsed to a Date. */
export const isoDateTimeSchema = z.string().transform((value, ctx) => {
  try {
    return parseIsoDateTime(value);
  } catch {
    ctx.addIssue({
      code: 'custom',
      message: 'Must be an ISO 8601 date-time with an offset, for example 2026-12-19T06:30:00Z',
    });
    return z.NEVER;
  }
});

/**
 * Whole years between two dates, by UTC calendar date. A birthday counts on its own date; someone born on 29 February
 * turns a year older on 1 March in years without a 29 February.
 */
export function fullYearsBetween(from: Date, to: Date): number {
  let years = to.getUTCFullYear() - from.getUTCFullYear();
  const beforeBirthday =
    to.getUTCMonth() < from.getUTCMonth() ||
    (to.getUTCMonth() === from.getUTCMonth() && to.getUTCDate() < from.getUTCDate());
  if (beforeBirthday) years -= 1;
  return years;
}
