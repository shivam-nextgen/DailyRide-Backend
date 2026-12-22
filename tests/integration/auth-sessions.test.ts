/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { hashRefreshToken } from '../../src/modules/auth/refresh-token.js';
import {
  InMemorySessionRevocations,
  RedisSessionRevocations,
  type SessionRevocations,
} from '../../src/modules/auth/session-revocations.js';
import { createSessionService } from '../../src/modules/auth/session.service.js';
import { findOrCreateUserForLogin } from '../../src/modules/users/user.service.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c03:${randomBytes(4).toString('hex')}:`;
const ACCESS_SECRET = buildTestEnv().JWT_ACCESS_SECRET;
const REFRESH_SECRET = buildTestEnv().JWT_REFRESH_SECRET;
const DAY = 86_400_000;

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

const collection = (name: string) => mongoose.connection.db!.collection(name);
const device = () => `device-${randomBytes(6).toString('hex')}`;

let sms: FakeSmsProvider;

beforeAll(async () => {
  await connectRedis(buildTestEnv());
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000); // building every index on a new database can be slow on Atlas

beforeEach(() => {
  sms = new FakeSmsProvider();
});

afterAll(async () => {
  const redis = getRedis();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  await disconnectRedis();
});

function app(
  options: { env?: Record<string, string>; sessionRevocations?: SessionRevocations } = {},
) {
  return createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
      ...options.env,
    },
    smsProvider: sms,
    rateLimiter: new RedisRateLimiter(
      () => getRedis(),
      `${PREFIX}rl:${randomBytes(3).toString('hex')}:`,
    ),
    sessionRevocations:
      options.sessionRevocations ?? new RedisSessionRevocations(() => getRedis(), `${PREFIX}rev:`),
  });
}

type Server = ReturnType<typeof app>;

async function signIn(
  server: Server,
  options: {
    mobile?: string;
    role?: 'passenger' | 'driver';
    deviceId?: string;
    fcmToken?: string;
  } = {},
) {
  const mobile = options.mobile ?? uniqueMobile();
  const role = options.role ?? 'passenger';
  const sent = await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });
  expect(sent.status).toBe(200);
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({
      mobile,
      app_role: role,
      otp: sms.lastTo(mobile)!.otp,
      device_id: options.deviceId ?? device(),
      ...(options.fcmToken ? { fcm_token: options.fcmToken } : {}),
    });
  return { mobile, res, data: res.body.data };
}

const refresh = (server: Server, token: string) =>
  request(server).post('/api/v1/auth/refresh-token').send({ refresh_token: token });
const logout = (server: Server, accessToken?: string) => {
  const req = request(server).post('/api/v1/auth/logout');
  return accessToken === undefined ? req : req.set('Authorization', `Bearer ${accessToken}`);
};

describe('sign in', () => {
  it('creates the account, the device and a session, and matches the OpenAPI contract', async () => {
    const server = app();
    const deviceId = device();
    const { mobile, res, data } = await signIn(server, {
      role: 'driver',
      deviceId,
      fcmToken: 'fcm-token-1',
    });
    expect(res.status).toBe(200);
    expect(validator('VerifyOtpResponse')(res.body)).toBe(true);
    expect(data).toMatchObject({
      tokenType: 'Bearer',
      expiresInSeconds: 900,
      refreshExpiresInSeconds: 30 * 86_400,
      isNewUser: true,
      profileComplete: false,
      user: { role: 'driver', status: 'active', name: null, language: 'en' },
    });

    const user = await collection('users').findOne({ mobile });
    expect(user).toMatchObject({ role: 'driver', status: 'active', isMobileVerified: true });
    expect(user!['lastLoginAt']).toBeInstanceOf(Date);
    expect(data.user.id).toBe(user!['_id'].toHexString());

    const devices = await collection('userDevices').find({ userId: user!['_id'] }).toArray();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ deviceId, fcmToken: 'fcm-token-1' });

    const tokens = await collection('refreshTokens').find({ userId: user!['_id'] }).toArray();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!['tokenHash']).toBe(hashRefreshToken(REFRESH_SECRET, data.refreshToken));
    expect(tokens[0]!['revokedAt']).toBeUndefined();
    // Neither token is stored in the clear.
    const dump = JSON.stringify(await collection('refreshTokens').find({}).toArray());
    expect(dump).not.toContain(data.refreshToken);
    expect(dump).not.toContain(data.accessToken);
  });

  it('puts the session id and role into the access token', async () => {
    const server = app();
    const { data } = await signIn(server, { role: 'passenger' });
    const claims = await createAccessTokenService({
      secret: ACCESS_SECRET,
      ttlSeconds: 900,
    }).verify(data.accessToken);
    expect(claims).toMatchObject({ userId: data.user.id, role: 'passenger' });
    const stored = await collection('refreshTokens').findOne({});
    expect(claims.sessionId).toBe(stored!['familyId'].toHexString());
  });

  it('signs the same account in again without creating a second one', async () => {
    const server = app();
    const first = await signIn(server);
    const second = await signIn(server, { mobile: first.mobile });
    expect(second.data.isNewUser).toBe(false);
    expect(second.data.user.id).toBe(first.data.user.id);
    expect(await collection('users').countDocuments({ mobile: first.mobile })).toBe(1);
  });

  it('refuses a number registered for the other role, without creating a session', async () => {
    const server = app();
    const first = await signIn(server, { role: 'passenger' });
    const before = await collection('refreshTokens').countDocuments();
    const second = await signIn(server, { mobile: first.mobile, role: 'driver' });
    expect(second.res.status).toBe(403);
    expect(second.res.body.code).toBe('ROLE_MISMATCH');
    expect(await collection('refreshTokens').countDocuments()).toBe(before);
    expect(await collection('users').countDocuments({ mobile: first.mobile })).toBe(1);
    expect((await collection('users').findOne({ mobile: first.mobile }))!['role']).toBe(
      'passenger',
    );
  });

  it.each(['blocked', 'deleted'])('refuses a %s account', async (status) => {
    const server = app();
    const first = await signIn(server);
    await collection('users').updateOne({ mobile: first.mobile }, { $set: { status } });
    const before = await collection('refreshTokens').countDocuments();
    const again = await signIn(server, { mobile: first.mobile });
    expect(again.res.status).toBe(403);
    expect(again.res.body.code).toBe('FORBIDDEN');
    expect(again.res.body.data).toBeUndefined();
    expect(await collection('refreshTokens').countDocuments()).toBe(before);
  });

  it('does not create an account or session for a wrong code', async () => {
    const server = app();
    const mobile = uniqueMobile();
    await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: 'passenger' });
    const wrong = sms.lastTo(mobile)!.otp === '000000' ? '000001' : '000000';
    const res = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({ mobile, app_role: 'passenger', otp: wrong, device_id: device() });
    expect(res.status).toBe(400);
    expect(await collection('users').countDocuments({ mobile })).toBe(0);
    expect(await collection('refreshTokens').countDocuments()).toBe(0);
  });

  it.each([
    ['no device_id', { device_id: undefined }],
    ['a too short device_id', { device_id: 'abc' }],
    ['a device_id with illegal characters', { device_id: 'device id with spaces' }],
    ['an unknown platform', { platform: 'windows-phone' }],
    ['an unknown field', { is_admin: true }],
  ])('answers 422 for %s', async (_name, extra) => {
    const server = app();
    const mobile = uniqueMobile();
    await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: 'passenger' });
    const res = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({
        mobile,
        app_role: 'passenger',
        otp: sms.lastTo(mobile)!.otp,
        device_id: device(),
        ...extra,
      });
    expect(res.status).toBe(422);
    // The code was not used up by a malformed request.
    expect(await collection('otpVerifications').countDocuments({ mobile, isUsed: false })).toBe(1);
  });

  it('keeps separate sessions for separate devices', async () => {
    const server = app();
    const a = await signIn(server);
    const b = await signIn(server, { mobile: a.mobile });
    expect((await refresh(server, a.data.refreshToken)).status).toBe(200);
    expect((await refresh(server, b.data.refreshToken)).status).toBe(200);
  });

  it("ends the device's earlier session when the same device signs in again", async () => {
    const server = app();
    const deviceId = device();
    const first = await signIn(server, { deviceId });
    const second = await signIn(server, { mobile: first.mobile, deviceId });
    expect((await refresh(server, first.data.refreshToken)).status).toBe(401);
    expect((await logout(server, first.data.accessToken)).status).toBe(401);
    expect((await refresh(server, second.data.refreshToken)).status).toBe(200);
    const old = await collection('refreshTokens').findOne({
      tokenHash: hashRefreshToken(REFRESH_SECRET, first.data.refreshToken),
    });
    expect(old).toMatchObject({ revokedReason: 'superseded' });
  });

  it('moves a push token to the user who signed in last on that phone', async () => {
    const server = app();
    const a = await signIn(server, { fcmToken: 'shared-fcm-token' });
    const b = await signIn(server, { fcmToken: 'shared-fcm-token' });
    const owners = await collection('userDevices').find({ fcmToken: 'shared-fcm-token' }).toArray();
    expect(owners).toHaveLength(1);
    expect(owners[0]!['userId'].toHexString()).toBe(b.data.user.id);
    expect(a.data.user.id).not.toBe(b.data.user.id);
  });
});

describe('refresh', () => {
  it('issues new tokens, and the contract matches', async () => {
    const server = app();
    const { data } = await signIn(server);
    const res = await refresh(server, data.refreshToken);
    expect(res.status).toBe(200);
    expect(validator('RefreshTokenResponse')(res.body)).toBe(true);
    expect(res.body.data.refreshToken).not.toBe(data.refreshToken);
    expect(res.body.data.accessToken).not.toBe(data.accessToken);
    const claimsA = await createAccessTokenService({
      secret: ACCESS_SECRET,
      ttlSeconds: 900,
    }).verify(data.accessToken);
    const claimsB = await createAccessTokenService({
      secret: ACCESS_SECRET,
      ttlSeconds: 900,
    }).verify(res.body.data.accessToken);
    expect(claimsB.sessionId).toBe(claimsA.sessionId); // same session
  });

  it('can be chained, each refresh token working once', async () => {
    const server = app();
    let { refreshToken } = (await signIn(server)).data;
    for (let i = 0; i < 4; i += 1) {
      const res = await refresh(server, refreshToken);
      expect(res.status).toBe(200);
      refreshToken = res.body.data.refreshToken;
    }
    expect(
      await collection('refreshTokens').countDocuments({ revokedAt: { $exists: false } }),
    ).toBe(1);
  });

  it('ends the whole session when a used refresh token is presented again (replay)', async () => {
    const server = app();
    const { data } = await signIn(server);
    const next = (await refresh(server, data.refreshToken)).body.data;
    // The old token comes back, as if someone had copied it.
    const replay = await refresh(server, data.refreshToken);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('UNAUTHORIZED');
    // Everything of the session is dead, including the newest tokens.
    expect((await refresh(server, next.refreshToken)).status).toBe(401);
    expect((await logout(server, next.accessToken)).status).toBe(401);
    expect((await logout(server, data.accessToken)).status).toBe(401);
    expect(
      await collection('refreshTokens').countDocuments({ revokedAt: { $exists: false } }),
    ).toBe(0);
    expect(await collection('refreshTokens').countDocuments({ revokedReason: 'replay' })).toBe(1);
  });

  it('detects the replay of a token several generations old', async () => {
    const server = app();
    const first = (await signIn(server)).data;
    let current = first.refreshToken;
    for (let i = 0; i < 3; i += 1)
      current = (await refresh(server, current)).body.data.refreshToken;
    expect((await refresh(server, first.refreshToken)).status).toBe(401);
    expect((await refresh(server, current)).status).toBe(401);
  });

  it('does not affect the other devices of the same user when one session is replayed', async () => {
    const server = app();
    const a = await signIn(server);
    const b = await signIn(server, { mobile: a.mobile });
    await refresh(server, a.data.refreshToken);
    expect((await refresh(server, a.data.refreshToken)).status).toBe(401); // replay on device A
    expect((await refresh(server, b.data.refreshToken)).status).toBe(200); // device B is fine
  });

  it('refuses an unknown token and does not reveal why', async () => {
    const server = app();
    const res = await refresh(server, randomBytes(32).toString('base64url'));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(res.body.message).toBe('The session has ended. Sign in again.');
  });

  it.each([
    ['too short', 'abc'],
    ['not base64url', `${'a'.repeat(42)}!`],
    ['empty', ''],
  ])('answers 422 for a refresh token that is %s', async (_name, token) => {
    const res = await refresh(app(), token);
    expect(res.status).toBe(422);
  });

  it('answers 422 for extra fields and a missing token', async () => {
    const server = app();
    expect((await request(server).post('/api/v1/auth/refresh-token').send({})).status).toBe(422);
    const { data } = await signIn(server);
    const res = await request(server)
      .post('/api/v1/auth/refresh-token')
      .send({ refresh_token: data.refreshToken, device_id: 'x' });
    expect(res.status).toBe(422);
    // A malformed request did not use the token up.
    expect((await refresh(server, data.refreshToken)).status).toBe(200);
  });

  it('refuses a blocked account and ends its session', async () => {
    const server = app();
    const { mobile, data } = await signIn(server);
    await collection('users').updateOne({ mobile }, { $set: { status: 'blocked' } });
    const res = await refresh(server, data.refreshToken);
    expect(res.status).toBe(401);
    expect(
      await collection('refreshTokens').countDocuments({ revokedAt: { $exists: false } }),
    ).toBe(0);
    expect((await logout(server, data.accessToken)).status).toBe(401);
  });

  it('limits refresh requests per IP', async () => {
    const server = app({ env: { REFRESH_IP_LIMIT_PER_MINUTE: '2' } });
    const token = randomBytes(32).toString('base64url');
    expect((await refresh(server, token)).status).toBe(401);
    expect((await refresh(server, token)).status).toBe(401);
    const limited = await refresh(server, token);
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
  });
});

describe('logout', () => {
  it('ends the session: access token, refresh token and the session record', async () => {
    const server = app();
    const { data } = await signIn(server);
    const res = await logout(server, data.accessToken);
    expect(res.status).toBe(200);
    expect(validator('LogoutResponse')(res.body)).toBe(true);
    expect((await logout(server, data.accessToken)).status).toBe(401);
    expect((await refresh(server, data.refreshToken)).status).toBe(401);
    expect(await collection('refreshTokens').countDocuments({ revokedReason: 'logout' })).toBe(1);
  });

  it('ends the newest tokens of a refreshed session too', async () => {
    const server = app();
    const first = (await signIn(server)).data;
    const next = (await refresh(server, first.refreshToken)).body.data;
    expect((await logout(server, next.accessToken)).status).toBe(200);
    expect((await refresh(server, next.refreshToken)).status).toBe(401);
    expect((await logout(server, first.accessToken)).status).toBe(401); // same session, older access token
  });

  it('leaves the other devices signed in', async () => {
    const server = app();
    const a = await signIn(server);
    const b = await signIn(server, { mobile: a.mobile });
    expect((await logout(server, a.data.accessToken)).status).toBe(200);
    expect((await refresh(server, b.data.refreshToken)).status).toBe(200);
    expect((await logout(server, b.data.accessToken)).status).toBe(200);
  });

  it('answers 401 without a token, with garbage, and with a token signed by someone else', async () => {
    const server = app();
    expect((await logout(server)).status).toBe(401);
    expect((await logout(server, 'garbage')).status).toBe(401);
    const forged = await createAccessTokenService({
      secret: 'forged-secret-forged-secret-forged-secret',
      ttlSeconds: 900,
    }).sign({
      userId: randomBytes(12).toString('hex'),
      role: 'driver',
      sessionId: randomBytes(12).toString('hex'),
    });
    const res = await logout(server, forged.token);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('refuses with 503 instead of accepting a token when the revocation store is down', async () => {
    const { data } = await signIn(app());
    const broken: SessionRevocations = {
      revoke: () => Promise.reject(new Error('redis down')),
      isRevoked: () => Promise.reject(new Error('redis down')),
    };
    const res = await logout(app({ sessionRevocations: broken }), data.accessToken);
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
  });

  it('still ends the session in the database when the revocation store is down', async () => {
    const server = app();
    const { data } = await signIn(server);
    const claims = await createAccessTokenService({
      secret: ACCESS_SECRET,
      ttlSeconds: 900,
    }).verify(data.accessToken);
    // Same data, a store that accepts reads but fails writes: the refresh tokens must still be revoked.
    const flaky: SessionRevocations = {
      revoke: () => Promise.reject(new Error('redis write failed')),
      isRevoked: () => Promise.resolve(false),
    };
    const flakyApp = app({ sessionRevocations: flaky });
    expect((await logout(flakyApp, data.accessToken)).status).toBe(200);
    expect((await refresh(server, data.refreshToken)).status).toBe(401);
    expect(
      await collection('refreshTokens').countDocuments({
        familyId: new mongoose.Types.ObjectId(claims.sessionId),
        revokedAt: { $exists: false },
      }),
    ).toBe(0);
  });
});

describe('session service (time and concurrency)', () => {
  const REFRESH_TTL = 30 * 86_400;
  let offsetMs = 0;
  const clock = { now: () => new Date(Date.now() + offsetMs) };
  const revocations = new InMemorySessionRevocations(() => clock.now().getTime());
  const sessions = () =>
    createSessionService({
      accessTokens: createAccessTokenService({ secret: ACCESS_SECRET, ttlSeconds: 900, clock }),
      revocations,
      config: {
        accessTtlSeconds: 900,
        refreshTtlSeconds: REFRESH_TTL,
        refreshHashSecret: REFRESH_SECRET,
      },
      clock,
    });

  async function newUser(role: 'passenger' | 'driver' = 'passenger') {
    const { user } = await findOrCreateUserForLogin({ mobile: uniqueMobile(), role });
    return user;
  }

  beforeEach(() => {
    offsetMs = 0;
  });

  it('refuses a refresh token after its lifetime, and accepts it just before', async () => {
    const user = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    offsetMs = REFRESH_TTL * 1000 - 1000;
    const renewed = await svc.refresh(started.refreshToken);
    expect(renewed.refreshToken).not.toBe(started.refreshToken);

    // Each refresh starts a new lifetime for the new token.
    offsetMs += 20 * DAY;
    const later = await svc.refresh(renewed.refreshToken);

    offsetMs += REFRESH_TTL * 1000 + 1000;
    await expect(svc.refresh(later.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('does not treat an expired, unused token as a replay', async () => {
    const user = await newUser();
    const svc = sessions();
    const a = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    const b = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    offsetMs = REFRESH_TTL * 1000 + 1000;
    await expect(svc.refresh(a.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    // Not a replay: no session was ended on its account.
    expect(await collection('refreshTokens').countDocuments({ revokedReason: 'replay' })).toBe(0);
    expect(b.refreshToken).toBeDefined();
  });

  it('shortens the life of a used token, so used tokens do not pile up for 30 days', async () => {
    const user = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    await svc.refresh(started.refreshToken);
    const used = await collection('refreshTokens').findOne({
      tokenHash: hashRefreshToken(REFRESH_SECRET, started.refreshToken),
    });
    expect(used!['revokedReason']).toBe('rotated');
    const remaining = used!['expiresAt'].getTime() - clock.now().getTime();
    expect(remaining).toBeLessThanOrEqual(7 * DAY);
    expect(remaining).toBeGreaterThan(6 * DAY);
  });

  it('lets exactly one of many parallel refreshes with the same token succeed', async () => {
    const user = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => svc.refresh(started.refreshToken)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason.code).toBe('UNAUTHORIZED');
    }
    // The losers looked like a replay, so the session is ended. At most one token chain remains usable: none.
    expect(
      await collection('refreshTokens').countDocuments({ revokedAt: { $exists: false } }),
    ).toBe(0);
  });

  it('never leaves more than one live refresh token in a session', async () => {
    const user = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    await Promise.allSettled(Array.from({ length: 6 }, () => svc.refresh(started.refreshToken)));
    const live = await collection('refreshTokens').countDocuments({
      userId: new mongoose.Types.ObjectId(user.id),
      revokedAt: { $exists: false },
    });
    expect(live).toBeLessThanOrEqual(1);
  });

  it('revokes every session of a user at once and marks their access tokens as ended', async () => {
    const user = await newUser();
    const other = await newUser();
    const svc = sessions();
    const a = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    const b = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    const unrelated = await svc.start(
      { userId: other.id, role: other.role },
      { deviceId: device() },
    );
    await svc.revokeAllForUser(user.id, 'revoked_all');
    await expect(svc.refresh(a.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(svc.refresh(b.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const tokens = createAccessTokenService({ secret: ACCESS_SECRET, ttlSeconds: 900, clock });
    expect(await revocations.isRevoked((await tokens.verify(a.accessToken)).sessionId)).toBe(true);
    expect(await revocations.isRevoked((await tokens.verify(b.accessToken)).sessionId)).toBe(true);
    expect(
      await revocations.isRevoked((await tokens.verify(unrelated.accessToken)).sessionId),
    ).toBe(false);
    await expect(svc.refresh(unrelated.refreshToken)).resolves.toBeDefined();
  });

  it('is idempotent when ending a session twice', async () => {
    const user = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: user.id, role: user.role }, { deviceId: device() });
    const sessionId = (await collection('refreshTokens').findOne({
      userId: new mongoose.Types.ObjectId(user.id),
    }))!['familyId'].toHexString();
    await svc.revokeSession(user.id, sessionId, 'logout');
    await expect(svc.revokeSession(user.id, sessionId, 'logout')).resolves.toBeUndefined();
    await expect(svc.refresh(started.refreshToken)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('only ends sessions of the given user', async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const svc = sessions();
    const started = await svc.start({ userId: owner.id, role: owner.role }, { deviceId: device() });
    const sessionId = (await collection('refreshTokens').findOne({
      userId: new mongoose.Types.ObjectId(owner.id),
    }))!['familyId'].toHexString();
    await svc.revokeSession(stranger.id, sessionId, 'logout'); // wrong owner: nothing happens to the database
    await expect(svc.refresh(started.refreshToken)).resolves.toBeDefined();
  });
});

describe('account creation', () => {
  it('creates exactly one account when many first sign-ins for a number race', async () => {
    const mobile = uniqueMobile();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => findOrCreateUserForLogin({ mobile, role: 'passenger' })),
    );
    expect(await collection('users').countDocuments({ mobile })).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.user.id)).size).toBe(1);
  });

  it('refuses the other role even when the first account was created a moment ago', async () => {
    const mobile = uniqueMobile();
    const [a, b] = await Promise.allSettled([
      findOrCreateUserForLogin({ mobile, role: 'passenger' }),
      findOrCreateUserForLogin({ mobile, role: 'driver' }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = [a, b].find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.code).toBe('ROLE_MISMATCH');
    expect(await collection('users').countDocuments({ mobile })).toBe(1);
  });
});
