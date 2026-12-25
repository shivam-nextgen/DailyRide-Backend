/**
 * Timezone- and DST-safe recurrence helpers using only built-in `Intl.DateTimeFormat`.
 *
 * Calendar dates are plain `YYYY-MM-DD` strings in the template's IANA timezone (e.g. `Asia/Kolkata`),
 * so generating occurrences never depends on the server process's local timezone.
 */

/** Decomposed local wall-clock calendar and clock fields in an IANA timezone. */
export interface LocalDateTimeParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

/** Single concrete UTC departure derived from a recurring ride template. */
export interface RecurringOccurrence {
  /** Calendar date in the template timezone (`YYYY-MM-DD`). */
  localDate: string;
  /** Exact UTC departure instant. */
  departureAt: Date;
  /** Deterministic idempotency key `<templateId>:<YYYY-MM-DD>`. */
  occurrenceKey: string;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

function parseDateString(dateStr: string): { year: number; month: number; day: number } {
  const match = DATE_RE.exec(dateStr);
  if (!match) throw new Error(`Invalid date string: ${dateStr}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Not a real calendar date: ${dateStr}`);
  }
  return { year, month, day };
}

function parseTimeString(timeStr: string): { hour: number; minute: number } {
  const match = TIME_RE.exec(timeStr);
  if (!match) throw new Error(`Invalid local time (expected HH:mm): ${timeStr}`);
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

/** Reads wall-clock date/time components of a UTC instant inside `timezone`. */
export function getLocalParts(utcDate: Date, timezone: string): LocalDateTimeParts {
  const parts = getFormatter(timezone).formatToParts(utcDate);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((p) => p.type === type)?.value;
    return Number(raw ?? '0');
  };
  const hour = read('hour');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    // Some engines format midnight as 24 even with h23.
    hour: hour === 24 ? 0 : hour,
    minute: read('minute'),
    second: read('second'),
  };
}

/** Offset of `timezone` relative to UTC, in milliseconds (`local - utc`). */
function timezoneOffsetMs(utcDate: Date, timezone: string): number {
  const p = getLocalParts(utcDate, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedUtc = Math.floor(utcDate.getTime() / 1000) * 1000;
  return asUtc - truncatedUtc;
}

/**
 * Converts a local wall-clock date (`YYYY-MM-DD`) and time (`HH:mm`) in an IANA timezone to the exact
 * UTC `Date`.
 *
 * - On **non-existent** DST spring-forward times (e.g. `2026-03-08 02:30` in `America/New_York`),
 *   returns `null` so the caller skips that skipped hour instead of silently shifting it unpredictably.
 * - On **ambiguous** DST fall-back times (e.g. `2026-11-01 01:30` in `America/New_York`), picks the
 *   **earlier** (pre-transition) occurrence deterministically.
 */
export function resolveLocalDateTimeToUtc(
  localDate: string,
  localTime: string,
  timezone: string,
): Date | null {
  const { year, month, day } = parseDateString(localDate);
  const { hour, minute } = parseTimeString(localTime);
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

  // Sample offsets 12h before and after to reliably detect both DST folds and gaps.
  const offsetBefore = timezoneOffsetMs(new Date(naiveUtcMs - 12 * 3600_000), timezone);
  const offsetAfter = timezoneOffsetMs(new Date(naiveUtcMs + 12 * 3600_000), timezone);
  const candidates = [...new Set([offsetBefore, offsetAfter])]
    .map((offset) => new Date(naiveUtcMs - offset))
    .sort((a, b) => a.getTime() - b.getTime());

  for (const candidate of candidates) {
    const actual = getLocalParts(candidate, timezone);
    if (
      actual.year === year &&
      actual.month === month &&
      actual.day === day &&
      actual.hour === hour &&
      actual.minute === minute
    ) {
      return candidate;
    }
  }
  // Non-existent wall-clock time during a spring-forward DST gap.
  return null;
}

/** Adds `days` to a plain calendar date string (`YYYY-MM-DD`). */
export function addCalendarDays(dateStr: string, days: number): string {
  const { year, month, day } = parseDateString(dateStr);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dayOut = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dayOut}`;
}

/** Day of week (0 = Sunday .. 6 = Saturday) for a plain calendar date string (`YYYY-MM-DD`). */
export function calendarDayOfWeek(dateStr: string): number {
  const { year, month, day } = parseDateString(dateStr);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** Calendar date (`YYYY-MM-DD`) of a UTC instant inside `timezone`. */
export function toLocalDateString(utcDate: Date, timezone: string): string {
  const p = getLocalParts(utcDate, timezone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Builds a deterministic idempotency key for one occurrence of a recurring template. */
export function buildOccurrenceKey(templateId: string, localDate: string): string {
  return `${templateId}:${localDate}`;
}

/**
 * Generates all valid UTC ride occurrences for a recurring template within `[fromDate, toDate]`
 * intersected with `[template.startDate, template.endDate]`.
 */
export function generateRecurringOccurrences(input: {
  templateId: string;
  timezone: string;
  localTime: string;
  daysOfWeek: readonly number[];
  startDate: string;
  endDate: string;
  fromDate: string;
  toDate: string;
}): RecurringOccurrence[] {
  const allowedDays = new Set(input.daysOfWeek);
  const windowStart = input.fromDate > input.startDate ? input.fromDate : input.startDate;
  const windowEnd = input.toDate < input.endDate ? input.toDate : input.endDate;
  if (windowStart > windowEnd) return [];

  const occurrences: RecurringOccurrence[] = [];
  let cursor = windowStart;
  while (cursor <= windowEnd) {
    if (allowedDays.has(calendarDayOfWeek(cursor))) {
      const departureAt = resolveLocalDateTimeToUtc(cursor, input.localTime, input.timezone);
      if (departureAt !== null) {
        occurrences.push({
          localDate: cursor,
          departureAt,
          occurrenceKey: buildOccurrenceKey(input.templateId, cursor),
        });
      }
    }
    cursor = addCalendarDays(cursor, 1);
  }
  return occurrences;
}
