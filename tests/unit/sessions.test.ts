/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { createHash } from 'node:crypto';
import express from 'express';
import { SignJWT } from 'jose';
import request from 'supertest';
import { AppError } from '../../src/errors/app-error.js';
import { createAuthenticate } from '../../src/middlewares/authenticate.js';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import {
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  createAccessTokenService,
} from '../../src/modules/auth/access-token.js';
import {
  generateRefreshToken,
  hashRefreshToken,
  REFRESH_TOKEN_PATTERN,
} from '../../src/modules/auth/refresh-token.js';
import {
  InMemorySessionRevocations,
  type SessionRevocations,
} from '../../src/modules/auth/session-revocations.js';
import { fixedClock } from '../../src/utils/date.js';
import { durationToSeconds } from '../../src/utils/duration.js';
import { fakeObjectId } from '../support/fixtures.js';

const SECRET = 'unit-test-access-secret-0123456789abcdef';
const claims = () => ({
  userId: fakeObjectId(),
  role: 'passenger' as const,
  sessionId: fakeObjectId(),
});

describe('durationToSeconds', () => {
  it.each([
    ['30s', 30],
    ['15m', 900],
    ['12h', 43_200],
    ['30d', 2_592_000],
  ])('converts %s to %i seconds', (input, seconds) => {
    expect(durationToSeconds(input)).toBe(seconds);
  });

  it.each(['', '15', 'm', '1.5h', '-5m', '10x', '0s', ' 5m'])('rejects %j', (input) => {
    expect(() => durationToSeconds(input)).toThrow(/Invalid duration/);
  });
});

describe('access tokens', () => {
  const clock = fixedClock('2030-01-01T00:00:00Z');
  const service = createAccessTokenService({ secret: SECRET, ttlSeconds: 900, clock });

  it('round-trips the claims', async () => {
    const input = claims();
    const { token, expiresInSeconds } = await service.sign(input);
    expect(expiresInSeconds).toBe(900);
    expect(await service.verify(token)).toEqual(input);
  });

  it('is a compact HS256 JWT that carries no personal data', async () => {
    const { token } = await service.sign(claims());
    const parse = (part: string | undefined) =>
      JSON.parse(Buffer.from(part ?? '', 'base64url').toString()) as Record<string, number>;
    const [h, p] = token.split('.');
    const header = parse(h);
    const payload = parse(p);
    expect(header).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(Object.keys(payload).sort()).toEqual(
      ['aud', 'exp', 'iat', 'iss', 'jti', 'role', 'sid', 'sub'].sort(),
    );
    expect((payload['exp'] ?? 0) - (payload['iat'] ?? 0)).toBe(900);
  });

  it('gives every token its own id', async () => {
    const input = claims();
    const a = await service.sign(input);
    const b = await service.sign(input);
    expect(a.token).not.toBe(b.token);
  });

  it('is valid until the last second before expiry, and not after', async () => {
    const { token } = await service.sign(claims());
    const at = (seconds: number) =>
      createAccessTokenService({
        secret: SECRET,
        ttlSeconds: 900,
        clock: fixedClock(new Date(clock.now().getTime() + seconds * 1000)),
      });
    await expect(at(899).verify(token)).resolves.toBeDefined();
    await expect(at(900).verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(at(86_400).verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects a token signed with another secret', async () => {
    const other = createAccessTokenService({ secret: 'x'.repeat(40), ttlSeconds: 900, clock });
    const { token } = await other.sign(claims());
    await expect(service.verify(token)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects a tampered payload', async () => {
    const { token } = await service.sign(claims());
    const [h, p, s] = token.split('.') as [string, string, string];
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
    payload['role'] = 'driver';
    const forged = [h, Buffer.from(JSON.stringify(payload)).toString('base64url'), s].join('.');
    await expect(service.verify(forged)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects the "none" algorithm and other algorithms', async () => {
    const { token } = await service.sign(claims());
    const [, p] = token.split('.') as [string, string, string];
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
    await expect(service.verify(none)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const hs512 = await new SignJWT({ role: 'passenger', sid: fakeObjectId() })
      .setProtectedHeader({ alg: 'HS512' })
      .setSubject(fakeObjectId())
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt(Math.floor(clock.now().getTime() / 1000))
      .setExpirationTime(Math.floor(clock.now().getTime() / 1000) + 900)
      .setJti('x')
      .sign(new TextEncoder().encode(SECRET));
    await expect(service.verify(hs512)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  async function signedWith(
    overrides: {
      iss?: string;
      aud?: string;
      sub?: string;
      role?: string;
      sid?: string;
      noJti?: boolean;
    } = {},
  ) {
    const now = Math.floor(clock.now().getTime() / 1000);
    let jwt = new SignJWT({
      role: overrides.role ?? 'passenger',
      sid: overrides.sid ?? fakeObjectId(),
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(overrides.sub ?? fakeObjectId())
      .setIssuer(overrides.iss ?? ACCESS_TOKEN_ISSUER)
      .setAudience(overrides.aud ?? ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + 900);
    if (!overrides.noJti) jwt = jwt.setJti('id');
    return jwt.sign(new TextEncoder().encode(SECRET));
  }

  it('accepts a correctly built token (control for the cases below)', async () => {
    await expect(service.verify(await signedWith())).resolves.toBeDefined();
  });

  it.each([
    ['another issuer', { iss: 'someone-else' }],
    ['an admin audience', { aud: 'dailyride:admin' }],
    ['a subject that is not an id', { sub: 'not-an-id' }],
    ['an unknown role', { role: 'admin' }],
    ['a session id that is not an id', { sid: 'abc' }],
    ['no token id', { noJti: true }],
  ])('rejects a token with %s', async (_name, overrides) => {
    await expect(service.verify(await signedWith(overrides))).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it.each(['', 'abc', 'a.b.c', 'Bearer x', '....'])('rejects the garbage %j', async (token) => {
    await expect(service.verify(token)).rejects.toBeInstanceOf(AppError);
  });

  it('reveals nothing in the error', async () => {
    const error = (await service.verify('a.b.c').catch((e: unknown) => e)) as AppError;
    expect(error.message).toBe('Invalid or expired access token');
  });
});

describe('refresh tokens', () => {
  it('are 43 characters of base64url (256 bits) and unique', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateRefreshToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) expect(token).toMatch(REFRESH_TOKEN_PATTERN);
  });

  it('are stored as a keyed hash, not a plain SHA-256', () => {
    const token = generateRefreshToken();
    const hash = hashRefreshToken('secret-a'.repeat(5), token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token);
    expect(hash).not.toBe(createHash('sha256').update(token).digest('hex'));
    expect(hashRefreshToken('secret-b'.repeat(5), token)).not.toBe(hash);
    expect(hashRefreshToken('secret-a'.repeat(5), token)).toBe(hash);
  });

  it('pattern rejects wrong length and characters', () => {
    for (const bad of [
      '',
      'a'.repeat(42),
      'a'.repeat(44),
      `${'a'.repeat(42)}+`,
      `${'a'.repeat(42)} `,
    ]) {
      expect(REFRESH_TOKEN_PATTERN.test(bad)).toBe(false);
    }
  });
});

describe('InMemorySessionRevocations', () => {
  it('remembers a revoked session until its entry expires', async () => {
    let now = 0;
    const store = new InMemorySessionRevocations(() => now);
    await store.revoke(['s1', 's2'], 60);
    expect(await store.isRevoked('s1')).toBe(true);
    expect(await store.isRevoked('other')).toBe(false);
    now = 59_000;
    expect(await store.isRevoked('s2')).toBe(true);
    now = 60_000;
    expect(await store.isRevoked('s1')).toBe(false);
  });
});

describe('authenticate middleware', () => {
  const clock = fixedClock('2030-01-01T00:00:00Z');
  const accessTokens = createAccessTokenService({ secret: SECRET, ttlSeconds: 900, clock });

  function appWith(revocations: SessionRevocations) {
    const app = express();
    app.get('/me', createAuthenticate({ accessTokens, revocations }), (req, res) => {
      res.json({ auth: req.auth });
    });
    app.use(errorHandler);
    return app;
  }

  it('sets req.auth from a valid token', async () => {
    const input = claims();
    const { token } = await accessTokens.sign(input);
    const res = await request(appWith(new InMemorySessionRevocations()))
      .get('/me')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.auth).toEqual({ kind: 'user', ...input });
  });

  it.each([
    ['no header', undefined],
    ['another scheme', 'Basic abc'],
    ['an empty token', 'Bearer '],
    ['a malformed token', 'Bearer not.a.token'],
    ['a huge token', `Bearer ${'a'.repeat(5000)}`],
  ])('answers 401 for %s', async (_name, header) => {
    const req = request(appWith(new InMemorySessionRevocations())).get('/me');
    const res = await (header === undefined ? req : req.set('Authorization', header));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('answers 401 for an expired token', async () => {
    const past = createAccessTokenService({
      secret: SECRET,
      ttlSeconds: 900,
      clock: fixedClock('2029-12-31T00:00:00Z'),
    });
    const { token } = await past.sign(claims());
    const res = await request(appWith(new InMemorySessionRevocations()))
      .get('/me')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
  });

  it('answers 401 once the session was revoked, and not for other sessions', async () => {
    const revocations = new InMemorySessionRevocations();
    const ended = claims();
    const other = claims();
    await revocations.revoke([ended.sessionId], 900);
    const server = appWith(revocations);
    const endedToken = (await accessTokens.sign(ended)).token;
    const otherToken = (await accessTokens.sign(other)).token;
    expect(
      (await request(server).get('/me').set('Authorization', `Bearer ${endedToken}`)).status,
    ).toBe(401);
    expect(
      (await request(server).get('/me').set('Authorization', `Bearer ${otherToken}`)).status,
    ).toBe(200);
  });

  it('refuses with 503 instead of accepting when the revocation store is down', async () => {
    const broken: SessionRevocations = {
      revoke: () => Promise.reject(new Error('redis down')),
      isRevoked: () => Promise.reject(new Error('redis down')),
    };
    const { token } = await accessTokens.sign(claims());
    const res = await request(appWith(broken)).get('/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(JSON.stringify(res.body)).not.toContain('redis down');
  });
});
