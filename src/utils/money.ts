import { z } from 'zod';
import type { Brand } from '../types/ids.js';

/**
 * Money is always an integer number of paise (1 rupee = 100 paise). Floating-point rupees are
 * never used. All arithmetic below works on safe integers, and any result outside the safe
 * integer range throws instead of silently losing precision.
 */
export type Paise = Brand<number, 'Paise'>;

const BASIS_POINTS_PER_UNIT = 10_000n; // 100.00% expressed in basis points

/** True for a non-negative safe integer. */
export function isPaise(value: unknown): value is Paise {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Validates and tags an amount in paise. Throws RangeError for floats, negatives and unsafe integers. */
export function paise(value: number): Paise {
  if (!isPaise(value)) {
    throw new RangeError('Paise must be a non-negative safe integer');
  }
  return value;
}

export function addPaise(a: Paise, b: Paise): Paise {
  return paise(a + b);
}

/** Subtracts `b` from `a`. Throws if the result would be negative, so balances cannot go below zero. */
export function subtractPaise(a: Paise, b: Paise): Paise {
  if (b > a) throw new RangeError('Insufficient amount: result would be negative');
  return paise(a - b);
}

export function sumPaise(values: readonly Paise[]): Paise {
  return values.reduce<Paise>((total, value) => addPaise(total, value), paise(0));
}

export function maxPaise(a: Paise, b: Paise): Paise {
  return a >= b ? a : b;
}

export function minPaise(a: Paise, b: Paise): Paise {
  return a <= b ? a : b;
}

/**
 * Computes `round(value * multiplier / divisor)` exactly, rounding halves up.
 * Uses BigInt so the intermediate product cannot overflow or lose precision.
 * All inputs must be non-negative safe integers and the divisor must be positive.
 */
export function mulDivRound(value: number, multiplier: number, divisor: number): Paise {
  for (const input of [value, multiplier, divisor]) {
    if (!Number.isSafeInteger(input) || input < 0) {
      throw new RangeError('mulDivRound inputs must be non-negative safe integers');
    }
  }
  if (divisor === 0) throw new RangeError('mulDivRound divisor must be positive');

  const numerator = BigInt(value) * BigInt(multiplier);
  const denominator = BigInt(divisor);
  const rounded = (numerator * 2n + denominator) / (denominator * 2n); // floor(x + 1/2)
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Amount exceeds the safe integer range');
  }
  return paise(Number(rounded));
}

/**
 * Converts a percentage with at most two decimal places (5, 2.5, 12.75) to basis points
 * (500, 250, 1275). Rejects values that cannot be represented exactly.
 */
export function percentToBasisPoints(percent: number): number {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new RangeError('Percent must be between 0 and 100');
  }
  const basisPoints = Math.round(percent * 100);
  if (Math.abs(basisPoints / 100 - percent) > 1e-9) {
    throw new RangeError('Percent must have at most two decimal places');
  }
  return basisPoints;
}

/** `amount` times `basisPoints` / 10,000, rounded half up. 500 basis points is 5%. */
export function applyBasisPoints(amount: Paise, basisPoints: number): Paise {
  if (!Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000) {
    throw new RangeError('Basis points must be an integer from 0 to 10000');
  }
  return mulDivRound(amount, basisPoints, Number(BASIS_POINTS_PER_UNIT));
}

/**
 * Parses a rupee string such as "20", "20.5" or "20.50" into paise without floating point.
 * Rejects negatives, more than two decimals, separators, signs and exponent notation.
 */
export function rupeesToPaise(rupees: string): Paise {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(rupees);
  if (!match) throw new RangeError('Invalid rupee amount');
  const whole = BigInt(match[1] ?? '0');
  const fraction = BigInt((match[2] ?? '').padEnd(2, '0') || '0');
  const total = whole * 100n + fraction;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Amount exceeds the safe integer range');
  }
  return paise(Number(total));
}

/** Plain rupee string with exactly two decimals, for example 2050 becomes "20.50". */
export function paiseToRupees(amount: Paise): string {
  const whole = Math.floor(amount / 100);
  const fraction = amount % 100;
  return `${String(whole)}.${String(fraction).padStart(2, '0')}`;
}

/** Display string with the Indian digit grouping, for example 12345600 becomes "₹1,23,456.00". */
export function formatInr(amount: Paise): string {
  const [whole = '0', fraction = '00'] = paiseToRupees(amount).split('.');
  const lastThree = whole.slice(-3);
  const rest = whole.slice(0, -3);
  const grouped =
    rest === '' ? lastThree : `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${lastThree}`;
  return `₹${grouped}.${fraction}`;
}

/** Zod schema for money fields in request bodies: a non-negative integer number of paise. */
export const paiseSchema = z
  .number()
  .int()
  .safe()
  .nonnegative()
  .transform((value) => value as Paise);
