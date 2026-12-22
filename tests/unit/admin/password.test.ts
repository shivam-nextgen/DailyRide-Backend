import {
  hashPassword,
  needsRehash,
  PASSWORD_MAX_LENGTH,
  validatePasswordStrength,
  verifyPassword,
} from '../../../src/modules/admin/password.js';

describe('password hashing', () => {
  const password = 'correct horse battery staple';

  it('verifies the right password and rejects a wrong one', async () => {
    const stored = await hashPassword(password);
    expect(await verifyPassword(password, stored)).toBe(true);
    expect(await verifyPassword(`${password}!`, stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  });

  it('uses a different salt every time, so equal passwords give different hashes', async () => {
    const [a, b] = await Promise.all([hashPassword(password), hashPassword(password)]);
    expect(a).not.toBe(b);
    expect(await verifyPassword(password, a)).toBe(true);
    expect(await verifyPassword(password, b)).toBe(true);
  });

  it('stores parameters and never the password', async () => {
    const stored = await hashPassword(password);
    expect(stored).toMatch(/^scrypt\$32768\$8\$3\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(stored).not.toContain(password);
  });

  it('treats equivalent Unicode forms as the same password', async () => {
    const stored = await hashPassword('caf\u00e9 au lait 123'); // precomposed é
    expect(await verifyPassword('cafe\u0301 au lait 123', stored)).toBe(true); // e + combining accent
  });

  it.each([
    '',
    'plain text',
    'scrypt$1$2$3',
    'scrypt$a$b$c$d$e',
    'bcrypt$32768$8$3$c2FsdA==$aGFzaA==',
    'scrypt$0$8$3$c2FsdA==$aGFzaA==',
    'scrypt$32768$8$3$$',
  ])('returns false for an unreadable stored hash (%s)', async (stored) => {
    expect(await verifyPassword(password, stored)).toBe(false);
  });

  it('refuses stored parameters that would exhaust memory', async () => {
    const hostile = `scrypt$${String(2 ** 24)}$8$1$c2FsdA==$aGFzaA==`;
    expect(await verifyPassword(password, hostile)).toBe(false);
  });

  it('does not hash-check absurdly long input', async () => {
    const stored = await hashPassword(password);
    expect(await verifyPassword('a'.repeat(PASSWORD_MAX_LENGTH + 1), stored)).toBe(false);
  });

  it('flags hashes made with weaker parameters for an upgrade', async () => {
    expect(needsRehash(await hashPassword(password))).toBe(false);
    expect(needsRehash('scrypt$16384$8$3$c2FsdA==$aGFzaA==')).toBe(true);
    expect(needsRehash('scrypt$32768$8$1$c2FsdA==$aGFzaA==')).toBe(true);
    expect(needsRehash('garbage')).toBe(true);
  });
});

describe('validatePasswordStrength', () => {
  it('accepts a long passphrase', () => {
    expect(validatePasswordStrength('correct horse battery staple')).toEqual([]);
    expect(validatePasswordStrength('a'.repeat(5) + 'bcdefghij')).toEqual([]);
  });

  it('enforces the length range', () => {
    expect(validatePasswordStrength('Sh0rt!pass')).toContain('must be at least 12 characters');
    expect(validatePasswordStrength('x1'.repeat(70))).toContain('must be at most 128 characters');
    expect(validatePasswordStrength('abcdefghijkl')).toEqual([]); // exactly 12
  });

  it('rejects repetitive and commonly used passwords', () => {
    expect(validatePasswordStrength('aaaaaaaaaaaaaa')).toContain('is too repetitive');
    expect(validatePasswordStrength('abababababab')).toContain('is too repetitive');
    expect(validatePasswordStrength('Password12345')).toContain('is a commonly used password');
    expect(validatePasswordStrength('DAILYRIDE123')).toContain('is a commonly used password');
  });

  it('rejects a password that contains the email name', () => {
    expect(validatePasswordStrength('shivam-secret-9', { email: 'shivam@example.com' })).toContain(
      'must not contain your email name',
    );
    // A very short local part would block too many ordinary passwords, so it is not checked.
    expect(validatePasswordStrength('long-secret-pass-9', { email: 'ab@example.com' })).toEqual([]);
  });

  it('reports every problem at once', () => {
    expect(validatePasswordStrength('aaa').length).toBeGreaterThanOrEqual(2);
  });
});
