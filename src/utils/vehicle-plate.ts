/**
 * Indian registration numbers as people write them (`GJ 05 AB 1234`, `gj-05-ab-1234`) become one
 * canonical form: upper case, no spaces or punctuation (`GJ05AB1234`).
 * Accepted shapes:
 * - State series: 2 letters, 1–2 digits, up to 3 letters, 1–4 digits (e.g. `GJ05AB1234`, `MH12A1`)
 * - Bharat series: 2 digits (year), `BH`, 4 digits, 1–2 letters (e.g. `22BH1234AA`)
 *
 * Returns `null` when the input does not match either format.
 */
const STATE_SERIES = /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{1,4}$/;
const BHARAT_SERIES = /^\d{2}BH\d{4}[A-Z]{1,2}$/;

/** Normalises an Indian vehicle registration plate string or returns `null` if invalid. */
export function normalizePlateNumber(input: string): string | null {
  if (typeof input !== 'string' || input.length > 20) return null;
  if (!/^[A-Za-z0-9\s\-.]+$/.test(input)) return null;
  const plate = input.replace(/[\s\-.]/g, '').toUpperCase();
  return STATE_SERIES.test(plate) || BHARAT_SERIES.test(plate) ? plate : null;
}
