/**
 * Mobile numbers are stored and compared in E.164 form (`+919876543210`), so the same person always maps
 * to the same string. Daily Ride launches in India, so only Indian numbers are accepted for now.
 *
 * Accepted spellings of one number: `9876543210`, `09876543210`, `919876543210`, `+919876543210`,
 * `+91 98765 43210`, `98765-43210`, `(+91) 98765 43210`. An Indian mobile number has 10 digits and starts
 * with 6, 7, 8 or 9.
 */

const INDIAN_MOBILE = /^[6-9]\d{9}$/;

/** Returns the E.164 form, or null if the input is not a valid Indian mobile number. */
export function normalizeMobile(input: string): string | null {
  if (typeof input !== 'string' || input.length > 30) return null;

  // Only separators people type are tolerated; anything else (letters, symbols) makes it invalid.
  if (!/^[+\d\s\-().]+$/.test(input)) return null;
  if ((input.match(/\+/g) ?? []).length > 1) return null;
  const hadPlus = input.trim().startsWith('+') || input.trim().startsWith('(+');
  let digits = input.replace(/\D/g, '');

  if (hadPlus && !digits.startsWith('91')) return null; // a plus sign means the country code is included
  if (digits.startsWith('91') && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith('0') && digits.length === 11) digits = digits.slice(1);

  return INDIAN_MOBILE.test(digits) ? `+91${digits}` : null;
}

/** `+919876543210` becomes `*********3210`, for places where the full number must not appear. */
export function maskMobile(mobile: string): string {
  return mobile.length <= 4 ? '****' : `${'*'.repeat(mobile.length - 4)}${mobile.slice(-4)}`;
}
