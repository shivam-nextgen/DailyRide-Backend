import {
  assertAdminMfaSatisfied,
  generateTotpCode,
  isAdminMfaRequired,
  TOTP_PERIOD_SECONDS,
  verifyTotpCode,
} from '../../../src/modules/admin/mfa-policy.js';

describe('Security hardening: admin MFA policy & TOTP (H07)', () => {
  // Base32 encoding of "12345678901234567890" (standard RFC test secret).
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const nowSec = 1_766_400_000;

  it('verifies valid TOTP codes within +/-1 window and rejects invalid/stale codes', () => {
    const current = generateTotpCode(secret, nowSec);
    const prev = generateTotpCode(secret, nowSec - TOTP_PERIOD_SECONDS);
    const tooOld = generateTotpCode(secret, nowSec - 5 * TOTP_PERIOD_SECONDS);

    expect(current).toMatch(/^\d{6}$/);
    expect(verifyTotpCode(secret, current, nowSec)).toBe(true);
    expect(verifyTotpCode(secret, prev, nowSec)).toBe(true);
    expect(verifyTotpCode(secret, tooOld, nowSec)).toBe(false);
    expect(verifyTotpCode(secret, 'abc123', nowSec)).toBe(false);
  });

  it('requires verified MFA for admins in production only', () => {
    expect(isAdminMfaRequired('development')).toBe(false);
    expect(isAdminMfaRequired('test')).toBe(false);
    expect(isAdminMfaRequired('production')).toBe(true);

    expect(() =>
      assertAdminMfaSatisfied({
        nodeEnv: 'development',
        mfaEnabled: false,
        mfaVerifiedInSession: false,
      }),
    ).not.toThrow();

    expect(() =>
      assertAdminMfaSatisfied({
        nodeEnv: 'production',
        mfaEnabled: true,
        mfaVerifiedInSession: false,
      }),
    ).toThrow(/MFA verification is required/);

    expect(() =>
      assertAdminMfaSatisfied({
        nodeEnv: 'production',
        mfaEnabled: false,
        mfaVerifiedInSession: false,
      }),
    ).toThrow(/MFA verification is required/);

    expect(() =>
      assertAdminMfaSatisfied({
        nodeEnv: 'production',
        mfaEnabled: true,
        mfaVerifiedInSession: true,
      }),
    ).not.toThrow();
  });
});
