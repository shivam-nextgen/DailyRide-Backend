import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Password hashing with scrypt from Node's standard library (no native build step).
 * Parameters follow OWASP's guidance (N=2^15, r=8, p=3). Stored format:
 * `scrypt$N$r$p$salt$hash` with base64 salt and hash, so parameters can be raised later and old
 * hashes upgraded on the next successful login (`needsRehash`).
 */
const PARAMS = { N: 2 ** 15, r: 8, p: 3 } as const;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MAX_MEMORY = 128 * 1024 * 1024; // scrypt needs about 128 * N * r bytes (32 MiB here)

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128; // bounds the work an attacker can force per request

function deriveKey(
  password: string,
  salt: Buffer,
  params: ScryptOptions,
  length: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, length, params, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** Hashes a password using scrypt with a fresh 16-byte random salt. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await deriveKey(password, salt, { ...PARAMS, maxmem: MAX_MEMORY }, KEY_LENGTH);
  return [
    'scrypt',
    PARAMS.N,
    PARAMS.r,
    PARAMS.p,
    salt.toString('base64'),
    key.toString('base64'),
  ].join('$');
}

interface Parsed {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  key: Buffer;
}

function parse(stored: string): Parsed | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [N, r, p] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  if (![N, r, p].every((n) => Number.isSafeInteger(n) && n > 0)) return null;
  const salt = Buffer.from(parts[4] ?? '', 'base64');
  const key = Buffer.from(parts[5] ?? '', 'base64');
  if (salt.length === 0 || key.length === 0) return null;
  return { N, r, p, salt, key };
}

/** Constant-time comparison. Returns false for a wrong password or an unreadable stored hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (!parsed || password.length > PASSWORD_MAX_LENGTH) return false;
  // Never trust stored parameters beyond the limits we ourselves would use.
  if (parsed.N > 2 ** 20 || parsed.r > 32 || parsed.p > 16) return false;
  const key = await deriveKey(
    password,
    parsed.salt,
    { N: parsed.N, r: parsed.r, p: parsed.p, maxmem: MAX_MEMORY },
    parsed.key.length,
  );
  return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
}

/** True when the stored hash uses weaker parameters than the current ones. */
export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  return !parsed || parsed.N < PARAMS.N || parsed.r < PARAMS.r || parsed.p < PARAMS.p;
}

const COMMON_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'passw0rd1234',
  '123456789012',
  '1234567890123',
  'qwertyuiop12',
  'qwerty123456',
  'iloveyou1234',
  'admin1234567',
  'administrator',
  'letmein12345',
  'welcome12345',
  'changeme1234',
  'dailyride123',
]);

/**
 * Checks a new password. Returns reasons it is rejected; empty means acceptable.
 * Length and a block list matter more than composition rules (NIST SP 800-63B).
 */
export function validatePasswordStrength(
  password: string,
  context: { email?: string } = {},
): string[] {
  const problems: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) {
    problems.push(`must be at least ${String(PASSWORD_MIN_LENGTH)} characters`);
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    problems.push(`must be at most ${String(PASSWORD_MAX_LENGTH)} characters`);
  }
  if (new Set(password).size < 5) problems.push('is too repetitive');
  if (COMMON_PASSWORDS.has(password.toLowerCase())) problems.push('is a commonly used password');

  const localPart = context.email?.split('@')[0]?.toLowerCase();
  if (localPart && localPart.length >= 4 && password.toLowerCase().includes(localPart)) {
    problems.push('must not contain your email name');
  }
  return problems;
}
