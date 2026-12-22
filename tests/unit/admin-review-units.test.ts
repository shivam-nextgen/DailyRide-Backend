import { SignJWT } from 'jose';
import { AppError } from '../../src/errors/app-error.js';
import {
  ADMIN_TOKEN_AUDIENCE,
  ADMIN_TOKEN_ISSUER,
  createAdminTokenService,
} from '../../src/modules/admin/admin-token.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { MAX_REASON_LENGTH } from '../../src/modules/driver/kyc-status.js';
import {
  MAX_NOTE_LENGTH,
  REASON_TEXT,
  reasonText,
  rejectBodySchema,
} from '../../src/modules/driver/review-reasons.js';
import { ReviewReasonCode } from '../../src/types/enums.js';
import { fixedClock } from '../../src/utils/date.js';
import { fakeObjectId } from '../support/fixtures.js';

const SECRET = 'unit-test-admin-secret-0123456789abcdefgh';
const clock = fixedClock('2030-01-01T00:00:00Z');
const tokens = createAdminTokenService({ secret: SECRET, ttlSeconds: 1800, clock });

describe('admin tokens', () => {
  it('round-trips the admin id, token version and issue time', async () => {
    const adminId = fakeObjectId();
    const { token, expiresInSeconds } = await tokens.sign(adminId, 3);
    expect(expiresInSeconds).toBe(1800);
    expect(await tokens.verify(token)).toEqual({
      adminId,
      issuedAtSeconds: Math.floor(clock.now().getTime() / 1000),
      tokenVersion: 3,
    });
  });

  it('carries nothing but the admin id and token version (no role, no permissions)', async () => {
    const { token } = await tokens.sign(fakeObjectId());
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'sub', 'tv']);
    expect(payload['aud']).toBe(ADMIN_TOKEN_AUDIENCE);
    expect(payload['tv']).toBe(0);
  });

  it('is valid until the last second, and not after', async () => {
    const { token } = await tokens.sign(fakeObjectId());
    const at = (seconds: number) =>
      createAdminTokenService({
        secret: SECRET,
        ttlSeconds: 1800,
        clock: fixedClock(new Date(clock.now().getTime() + seconds * 1000)),
      });
    await expect(at(1799).verify(token)).resolves.toBeDefined();
    await expect(at(1800).verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a token signed with another secret', async () => {
    const other = createAdminTokenService({ secret: 'x'.repeat(40), ttlSeconds: 1800, clock });
    const { token } = await other.sign(fakeObjectId());
    await expect(tokens.verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a passenger or driver token, even if it were signed with the same secret', async () => {
    const userTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900, clock });
    const { token } = await userTokens.sign({
      userId: fakeObjectId(),
      role: 'driver',
      sessionId: fakeObjectId(),
    });
    await expect(tokens.verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('is refused by the passenger and driver verification (the other direction)', async () => {
    const userTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900, clock });
    const { token } = await tokens.sign(fakeObjectId());
    await expect(userTokens.verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  async function signed(
    overrides: {
      iss?: string;
      aud?: string;
      sub?: string;
      noJti?: boolean;
      alg?: string;
      tv?: unknown;
    } = {},
  ) {
    const now = Math.floor(clock.now().getTime() / 1000);
    const claims = overrides.tv === 'omit' ? {} : { tv: overrides.tv ?? 0 };
    let jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: overrides.alg ?? 'HS256' })
      .setSubject(overrides.sub ?? fakeObjectId())
      .setIssuer(overrides.iss ?? ADMIN_TOKEN_ISSUER)
      .setAudience(overrides.aud ?? ADMIN_TOKEN_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + 1800);
    if (!overrides.noJti) jwt = jwt.setJti('id');
    return jwt.sign(new TextEncoder().encode(SECRET));
  }

  it('accepts a correctly built token (control for the cases below)', async () => {
    await expect(tokens.verify(await signed())).resolves.toBeDefined();
  });

  it.each([
    ['another issuer', { iss: 'someone-else' }],
    ['the passenger audience', { aud: 'dailyride:user' }],
    ['a subject that is not an id', { sub: 'admin' }],
    ['no token id', { noJti: true }],
    ['another algorithm', { alg: 'HS512' }],
    ['no token version', { tv: 'omit' }],
    ['a negative token version', { tv: -1 }],
    ['a non-integer token version', { tv: 1.5 }],
  ])('refuses a token with %s', async (_name, overrides) => {
    await expect(tokens.verify(await signed(overrides))).rejects.toBeInstanceOf(AppError);
  });

  it.each(['', 'abc', 'a.b.c', '....'])(
    'refuses the garbage %j with the same message',
    async (token) => {
      const error = (await tokens.verify(token).catch((e: unknown) => e)) as AppError;
      expect(error).toBeInstanceOf(AppError);
      expect(error.message).toBe('Invalid or expired access token');
    },
  );
});

describe('rejection reasons', () => {
  it('has a sentence for every code, and OTHER has none of its own', () => {
    for (const code of ReviewReasonCode.values) expect(code in REASON_TEXT).toBe(true);
    for (const code of ReviewReasonCode.values.filter((c) => c !== 'OTHER')) {
      expect(REASON_TEXT[code].length).toBeGreaterThan(10);
    }
    expect(REASON_TEXT.OTHER).toBe('');
  });

  it('writes the sentence of the code, then the note', () => {
    expect(reasonText('DOCUMENT_EXPIRED', undefined)).toBe(REASON_TEXT.DOCUMENT_EXPIRED);
    expect(reasonText('DOCUMENT_MISMATCH', 'Name differs.')).toBe(
      `${REASON_TEXT.DOCUMENT_MISMATCH} Name differs.`,
    );
    expect(reasonText('OTHER', 'Photo is of a screen.')).toBe('Photo is of a screen.');
  });

  it('never goes over the stored limit, even with the longest note', () => {
    for (const code of ReviewReasonCode.values) {
      const text = reasonText(code, 'x'.repeat(MAX_NOTE_LENGTH));
      expect(text.length).toBeLessThanOrEqual(MAX_REASON_LENGTH);
    }
  });

  it('refuses an empty reason', () => {
    expect(() => reasonText('OTHER', undefined)).toThrow();
  });
});

describe('rejection body', () => {
  it('accepts a code alone, or with a note', () => {
    expect(rejectBodySchema.parse({ reason_code: 'DOCUMENT_UNREADABLE' })).toEqual({
      reason_code: 'DOCUMENT_UNREADABLE',
    });
    expect(
      rejectBodySchema.parse({ reason_code: 'DOCUMENT_INVALID', note: '  Looks   edited ' }),
    ).toEqual({
      reason_code: 'DOCUMENT_INVALID',
      note: 'Looks edited',
    });
  });

  it('needs a note for OTHER', () => {
    expect(rejectBodySchema.safeParse({ reason_code: 'OTHER' }).success).toBe(false);
    expect(rejectBodySchema.safeParse({ reason_code: 'OTHER', note: '   ' }).success).toBe(false);
    expect(rejectBodySchema.safeParse({ reason_code: 'OTHER', note: 'Because' }).success).toBe(
      true,
    );
  });

  it.each(['', 'nope', 'document_expired', 'DOCUMENT_EXPIRED ', 7, null])(
    'refuses the code %j',
    (reason_code) => {
      expect(rejectBodySchema.safeParse({ reason_code }).success).toBe(false);
    },
  );

  it('limits the note to 300 characters and refuses line breaks and control characters', () => {
    expect(
      rejectBodySchema.safeParse({ reason_code: 'DOCUMENT_INVALID', note: 'a'.repeat(300) })
        .success,
    ).toBe(true);
    expect(
      rejectBodySchema.safeParse({ reason_code: 'DOCUMENT_INVALID', note: 'a'.repeat(301) })
        .success,
    ).toBe(false);
    for (const note of ['line\nbreak', 'tab\there', 'nul\u0000', 'bell\u0007']) {
      expect(rejectBodySchema.safeParse({ reason_code: 'DOCUMENT_INVALID', note }).success).toBe(
        false,
      );
    }
  });

  it.each(['status', 'kycStatus', 'reason', 'rejectionReason', 'approved_by', 'driver_id'])(
    'refuses the field %s',
    (field) => {
      expect(
        rejectBodySchema.safeParse({ reason_code: 'DOCUMENT_INVALID', [field]: 'x' }).success,
      ).toBe(false);
    },
  );
});
