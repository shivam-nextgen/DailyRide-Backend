/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { UserModel } from '../../src/modules/users/user.model.js';
import { findOrCreateUserForLogin } from '../../src/modules/users/user.service.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import type { UserRole } from '../../src/types/enums.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c04:${randomBytes(4).toString('hex')}:`;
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

function app() {
  return createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
    },
    smsProvider: sms,
    rateLimiter: new RedisRateLimiter(() => getRedis(), `${PREFIX}rl:`),
  });
}

type Server = ReturnType<typeof app>;

const sendOtp = (server: Server, mobile: string, role: UserRole) =>
  request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });

/** Verifies the newest code sent to `mobile` for `role`. Codes of both roles can be live at once. */
const verifyOtp = (server: Server, mobile: string, role: UserRole, otp: string) =>
  request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ mobile, app_role: role, otp, device_id: device() });

/** spelled is how the person typed the number; the code is looked up under the stored E.164 form. */
async function signIn(server: Server, mobile: string, role: UserRole, spelled = mobile) {
  expect((await sendOtp(server, spelled, role)).status).toBe(200);
  return verifyOtp(server, spelled, role, sms.lastTo(mobile)!.otp);
}

describe('one mobile number, one role (service)', () => {
  it('creates the account with the role of the app', async () => {
    const mobile = uniqueMobile();
    const { user, created } = await findOrCreateUserForLogin({ mobile, role: 'driver' });
    expect(created).toBe(true);
    expect(user.role).toBe('driver');
    expect(await collection('users').countDocuments({ mobile })).toBe(1);
  });

  it('leaves the account untouched when the other role tries to sign in', async () => {
    const mobile = uniqueMobile();
    await findOrCreateUserForLogin({ mobile, role: 'passenger' });
    const before = await collection('users').findOne({ mobile });
    await new Promise((resolve) => setTimeout(resolve, 15)); // so a changed updatedAt would show
    await expect(findOrCreateUserForLogin({ mobile, role: 'driver' })).rejects.toMatchObject({
      code: 'ROLE_MISMATCH',
    });
    expect(await collection('users').findOne({ mobile })).toEqual(before);
  });

  it('does not write to the account when the right role signs in again', async () => {
    const mobile = uniqueMobile();
    await findOrCreateUserForLogin({ mobile, role: 'passenger' });
    const before = await collection('users').findOne({ mobile });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const again = await findOrCreateUserForLogin({ mobile, role: 'passenger' });
    expect(again.created).toBe(false);
    expect(await collection('users').findOne({ mobile })).toEqual(before);
  });

  it('keeps one account and one role when both apps race, many times over', async () => {
    for (let round = 0; round < 5; round += 1) {
      const mobile = uniqueMobile();
      const roles: UserRole[] = Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0 ? 'passenger' : 'driver',
      );
      const results = await Promise.allSettled(
        roles.map((role) => findOrCreateUserForLogin({ mobile, role })),
      );
      const docs = await collection('users').find({ mobile }).toArray();
      expect(docs).toHaveLength(1);
      const winner = docs[0]!['role'] as UserRole;
      results.forEach((result, i) => {
        if (roles[i] === winner) {
          expect(result.status).toBe('fulfilled');
        } else {
          expect(result.status).toBe('rejected');
          expect((result as PromiseRejectedResult).reason.code).toBe('ROLE_MISMATCH');
        }
      });
      expect(
        results.filter((r) => r.status === 'fulfilled' && (r.value as any).created),
      ).toHaveLength(1);
    }
  });
});

describe('the role cannot be changed through the application', () => {
  async function account(role: UserRole = 'passenger') {
    const mobile = uniqueMobile();
    await findOrCreateUserForLogin({ mobile, role });
    return mobile;
  }
  const stored = async (mobile: string) => (await collection('users').findOne({ mobile }))!;

  it.each([
    [
      'updateOne',
      (m: string) => UserModel.updateOne({ mobile: m }, { $set: { role: 'driver' } }).exec(),
    ],
    [
      'updateMany',
      (m: string) => UserModel.updateMany({ mobile: m }, { $set: { role: 'driver' } }).exec(),
    ],
    [
      'findOneAndUpdate',
      (m: string) => UserModel.findOneAndUpdate({ mobile: m }, { $set: { role: 'driver' } }).exec(),
    ],
    [
      'an update without an operator',
      (m: string) => UserModel.updateOne({ mobile: m }, { role: 'driver' }).exec(),
    ],
    [
      'a pipeline update',
      (m: string) =>
        UserModel.updateOne({ mobile: m }, [{ $set: { role: 'driver' } }], {
          updatePipeline: true,
        }).exec(),
    ],
    [
      'replaceOne',
      (m: string) =>
        UserModel.replaceOne({ mobile: m }, { role: 'driver', mobile: m } as any).exec(),
    ],
    [
      'bulkWrite',
      (m: string) =>
        UserModel.bulkWrite([
          { updateOne: { filter: { mobile: m }, update: { $set: { role: 'driver' } } } },
        ]),
    ],
  ])('rejects the change through %s', async (_name, change) => {
    const mobile = await account('passenger');
    const before = await stored(mobile);
    await expect(change(mobile)).rejects.toThrow(/locked/);
    expect(await stored(mobile)).toEqual(before);
  });

  it('rejects the change on a loaded document', async () => {
    const mobile = await account('passenger');
    const doc = await UserModel.findOne({ mobile });
    doc!.role = 'driver';
    await expect(doc!.save()).rejects.toThrow();
    expect((await stored(mobile))['role']).toBe('passenger');
  });

  it('rejects changing the mobile number the same ways', async () => {
    const mobile = await account('passenger');
    const other = uniqueMobile();
    await expect(
      UserModel.updateOne({ mobile }, { $set: { mobile: other } }).exec(),
    ).rejects.toThrow(/locked/);
    const doc = await UserModel.findOne({ mobile });
    doc!.mobile = other;
    await expect(doc!.save()).rejects.toThrow();
    expect(await collection('users').countDocuments({ mobile: other })).toBe(0);
  });

  it('still allows ordinary updates such as the name', async () => {
    const mobile = await account('driver');
    await UserModel.updateOne({ mobile }, { $set: { name: 'Asha' } });
    expect((await stored(mobile))['name']).toBe('Asha');
  });

  it('is backed by a unique index: a second account for the number is impossible', async () => {
    const mobile = await account('passenger');
    const duplicate = {
      role: 'driver',
      countryCode: '+91',
      mobile,
      language: 'en',
      status: 'active',
    };
    await expect(collection('users').insertOne({ ...duplicate })).rejects.toMatchObject({
      code: 11000,
    });
    await expect(UserModel.create({ ...duplicate } as any)).rejects.toMatchObject({ code: 11000 });
    expect(await collection('users').countDocuments({ mobile })).toBe(1);
  });

  it.each(['9876543210', '+91 98765 43210', '+449876543210', 'abc', ''])(
    'refuses to store the unnormalised number %j',
    async (mobile) => {
      await expect(
        UserModel.create({ role: 'passenger', countryCode: '+91', mobile } as any),
      ).rejects.toThrow();
    },
  );
});

describe('one mobile number, one role (HTTP)', () => {
  it('lets the registered role in and refuses the other app, in both directions', async () => {
    const server = app();
    for (const [first, second] of [
      ['passenger', 'driver'],
      ['driver', 'passenger'],
    ] as const) {
      const mobile = uniqueMobile();
      const created = await signIn(server, mobile, first);
      expect(created.status).toBe(200);
      const refused = await signIn(server, mobile, second);
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('ROLE_MISMATCH');
      expect(refused.body.data).toBeUndefined();
      expect(JSON.stringify(refused.body)).not.toContain(first); // the stored role is not revealed
      // The first app still works.
      expect((await signIn(server, mobile, first)).status).toBe(200);
      expect((await collection('users').findOne({ mobile }))!['role']).toBe(first);
    }
  });

  it('creates no session, device or token for the refused app, and uses up its code', async () => {
    const server = app();
    const mobile = uniqueMobile();
    await signIn(server, mobile, 'passenger');
    const counts = async () => [
      await collection('refreshTokens').countDocuments(),
      await collection('userDevices').countDocuments(),
    ];
    const before = await counts();
    const refused = await signIn(server, mobile, 'driver');
    expect(refused.status).toBe(403);
    expect(await counts()).toEqual(before);
    // The code was used up, so it cannot be tried again for another role or guessed further.
    const again = await verifyOtp(server, mobile, 'driver', sms.lastTo(mobile)!.otp);
    expect(again.status).toBe(400);
    expect(again.body.code).toBe('OTP_INVALID');
  });

  it('does not tell anyone which role a number has before the code is proven', async () => {
    const server = app();
    const mobile = uniqueMobile();
    await signIn(server, mobile, 'passenger');
    const known = await sendOtp(server, mobile, 'driver');
    const unknown = await sendOtp(server, uniqueMobile(), 'driver');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
  });

  it('treats every way of writing a number as the same account', async () => {
    const server = app();
    const mobile = uniqueMobile(); // +9190xxxxxxxx
    const local = mobile.slice(3);
    const first = await signIn(server, mobile, 'passenger');
    const spellings = [
      local,
      `0${local}`,
      `91${local}`,
      `+91 ${local.slice(0, 5)} ${local.slice(5)}`,
      `${local.slice(0, 5)}-${local.slice(5)}`,
    ];
    for (const spelling of spellings) {
      const res = await signIn(server, mobile, 'passenger', spelling);
      expect(res.status).toBe(200);
      expect(res.body.data.user.id).toBe(first.body.data.user.id);
      expect(res.body.data.isNewUser).toBe(false);
      // The other app is refused whichever way the number is written.
      expect((await signIn(server, mobile, 'driver', spelling)).status).toBe(403);
    }
    expect(await collection('users').countDocuments({})).toBe(1);
  });

  it('gives exactly one app the account when both verify a code for a new number at once', async () => {
    const server = app();
    for (let round = 0; round < 4; round += 1) {
      const mobile = uniqueMobile();
      // Both apps hold a valid code for the same new number.
      await sendOtp(server, mobile, 'passenger');
      const passengerCode = sms.lastTo(mobile)!.otp;
      await sendOtp(server, mobile, 'driver');
      const driverCode = sms.lastTo(mobile)!.otp;

      const [p, d] = await Promise.all([
        verifyOtp(server, mobile, 'passenger', passengerCode),
        verifyOtp(server, mobile, 'driver', driverCode),
      ]);
      expect([p.status, d.status].sort()).toEqual([200, 403]);
      const [winner, winnerRole, loser] = p.status === 200 ? [p, 'passenger', d] : [d, 'driver', p];
      expect(loser.body.code).toBe('ROLE_MISMATCH');
      expect(winner.body.data.isNewUser).toBe(true);
      expect(winner.body.data.user.role).toBe(winnerRole);

      const accounts = await collection('users').find({ mobile }).toArray();
      expect(accounts).toHaveLength(1);
      expect(accounts[0]!['role']).toBe(winnerRole);
      const userId = accounts[0]!['_id'];
      expect(await collection('refreshTokens').countDocuments({ userId })).toBe(1);
      expect(await collection('userDevices').countDocuments({ userId })).toBe(1);
    }
  });

  it('issues tokens with the stored role, and keeps it through a refresh', async () => {
    const server = app();
    const mobile = uniqueMobile();
    const res = await signIn(server, mobile, 'driver');
    const tokens = createAccessTokenService({
      secret: buildTestEnv().JWT_ACCESS_SECRET,
      ttlSeconds: 900,
    });
    expect((await tokens.verify(res.body.data.accessToken)).role).toBe('driver');
    const refreshed = await request(server)
      .post('/api/v1/auth/refresh-token')
      .send({ refresh_token: res.body.data.refreshToken });
    expect(refreshed.status).toBe(200);
    expect((await tokens.verify(refreshed.body.data.accessToken)).role).toBe('driver');
  });
});
