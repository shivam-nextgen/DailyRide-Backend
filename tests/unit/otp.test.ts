import {
  generateOtp,
  hashOtp,
  otpMatches,
  OTP_LENGTH,
  type OtpBinding,
} from '../../src/modules/auth/otp.js';

const SECRET = 's'.repeat(40);
const binding: OtpBinding = {
  mobile: '+919876543210',
  purpose: 'login',
  appRole: 'passenger',
  recordId: 'a'.repeat(24),
};

describe('generateOtp', () => {
  it('always returns exactly six digits, including leading zeros', () => {
    for (let i = 0; i < 2000; i += 1) {
      expect(generateOtp()).toMatch(new RegExp(`^\\d{${String(OTP_LENGTH)}}$`));
    }
  });

  it('is not constant', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateOtp()));
    expect(codes.size).toBeGreaterThan(40);
  });
});

describe('hashOtp', () => {
  it('is a 64-character hex digest that does not contain the code', () => {
    const hash = hashOtp(SECRET, '123456', binding);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('123456');
  });

  it('is deterministic', () => {
    expect(hashOtp(SECRET, '123456', binding)).toBe(hashOtp(SECRET, '123456', binding));
  });

  it('depends on the secret, the code and every binding field', () => {
    const base = hashOtp(SECRET, '123456', binding);
    expect(hashOtp('t'.repeat(40), '123456', binding)).not.toBe(base);
    expect(hashOtp(SECRET, '123457', binding)).not.toBe(base);
    expect(hashOtp(SECRET, '123456', { ...binding, mobile: '+919876543211' })).not.toBe(base);
    expect(hashOtp(SECRET, '123456', { ...binding, purpose: 'other' })).not.toBe(base);
    expect(hashOtp(SECRET, '123456', { ...binding, appRole: 'driver' })).not.toBe(base);
    expect(hashOtp(SECRET, '123456', { ...binding, recordId: 'b'.repeat(24) })).not.toBe(base);
  });

  it('is not a plain SHA-256 of the code', async () => {
    const { createHash } = await import('node:crypto');
    expect(hashOtp(SECRET, '123456', binding)).not.toBe(
      createHash('sha256').update('123456').digest('hex'),
    );
  });
});

describe('otpMatches', () => {
  const stored = hashOtp(SECRET, '123456', binding);

  it('accepts the right code', () => {
    expect(otpMatches(SECRET, '123456', binding, stored)).toBe(true);
  });

  it('rejects a wrong code', () => {
    expect(otpMatches(SECRET, '654321', binding, stored)).toBe(false);
  });

  it('rejects the right code for another binding', () => {
    expect(otpMatches(SECRET, '123456', { ...binding, appRole: 'driver' }, stored)).toBe(false);
    expect(otpMatches(SECRET, '123456', { ...binding, recordId: 'c'.repeat(24) }, stored)).toBe(
      false,
    );
  });

  it('rejects a malformed or short stored hash instead of throwing', () => {
    expect(otpMatches(SECRET, '123456', binding, 'abcd')).toBe(false);
    expect(otpMatches(SECRET, '123456', binding, '')).toBe(false);
  });
});
