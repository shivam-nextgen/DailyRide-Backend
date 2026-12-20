const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86_400 } as const;

/**
 * Converts the duration strings used in the configuration (`15m`, `30d`, `3600s`, `12h`) into seconds.
 * The environment validation already guarantees the format, so anything else is a programming error.
 */
export function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match)
    throw new Error(`Invalid duration "${value}": expected a form like 15m, 30d or 3600s`);
  const seconds = Number(match[1]) * UNIT_SECONDS[match[2] as keyof typeof UNIT_SECONDS];
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error(`Invalid duration "${value}": must be a positive number of seconds`);
  }
  return seconds;
}
