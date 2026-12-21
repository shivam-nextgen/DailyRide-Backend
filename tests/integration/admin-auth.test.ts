/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
import { randomBytes, scryptSync } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { createAdminTokenService } from '../../src/modules/admin/admin-token.js';
import {
  ADMIN_LOGIN_ATTEMPTS,
  ADMIN_PASSWORD_ATTEMPTS,
} from '../../src/modules/admin/admin-auth.service.js';
import { AdminModel, RolePermissionModel } from '../../src/modules/admin/admin.model.js';
import { needsRehash, verifyPassword } from '../../src/modules/admin/password.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import type { RateLimiter } from '../../src/services/rate-limiter.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { createTestAdmin, TEST_ADMIN_PASSWORD } from '../support/admin.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c08a:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const ENV = buildTestEnv();
const NEW_PASSWORD = 'amber-harbor-seventeen-ridge';

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

let sms: FakeSmsProvider;
let server: ReturnType<typeof createTestApp>;

function buildApp(env: Record<string, string> = {}, rateLimiter?: RateLimiter) {
  return createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
      ...env,
    },
    smsProvider: sms,
    rateLimiter:
      rateLimiter ??
      new RedisRateLimiter(() => getRedis(), `${PREFIX}${randomBytes(3).toString('hex')}:`),
  });
}

beforeAll(async () => {
  await connectRedis(ENV);
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000);

beforeEach(() => {
  sms = new FakeSmsProvider();
  server = buildApp();
});

afterAll(async () => {
  const redis = getRedis();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  await disconnectRedis();
});

const login = (email: string, password: string) =>
  request(server).post('/api/v1/admin/auth/login').send({ email, password });
const changePassword = (token: string, body: object) =>
  request(server)
    .post('/api/v1/admin/auth/change-password')
    .set({ Authorization: `Bearer ${token}` })
    .send(body);
const listDrivers = (token?: string) => {
  const req = request(server).get('/api/v1/admin/drivers');
  return token ? req.set({ Authorization: `Bearer ${token}` }) : req;
};

describe('POST /admin/auth/login', () => {
  it('signs an admin in, matches the contract, and records it', async () => {
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const res = await login(admin.email, admin.password);
    expect(res.status).toBe(200);
    expect(validator('AdminLoginResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      tokenType: 'Bearer',
      expiresInSeconds: 1800,
      mustChangePassword: false,
      admin: { id: admin.id, email: admin.email },
    });
    // The token works at once.
    expect((await listDrivers(res.body.data.accessToken)).status).toBe(200);
    expect(
      (await collection('admins').findOne({ email: admin.email }))!['lastLoginAt'],
    ).toBeInstanceOf(Date);
    expect(await AuditLogModel.findOne({ action: 'admin.login' }).lean()).toMatchObject({
      actorType: 'admin',
      actorId: admin.id,
      entity: 'admin',
      entityId: admin.id,
    });
  });

  it('never returns or logs the password or its hash', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    const res = await login(admin.email, admin.password);
    const everything = JSON.stringify(res.body) + JSON.stringify(await AuditLogModel.find().lean());
    expect(everything).not.toContain(admin.password);
    expect(everything).not.toContain('scrypt$');
    expect(res.body.data.admin).not.toHaveProperty('passwordHash');
  });

  it('accepts the email in any case and with spaces around it', async () => {
    const admin = await createTestAdmin({ permissions: [], email: 'mixed.case@dailyride.test' });
    expect((await login('  Mixed.CASE@DailyRide.test ', admin.password)).status).toBe(200);
  });

  it('gives the same answer for a wrong password, an unknown email and an inactive admin', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    const inactive = await createTestAdmin({ permissions: [], isActive: false });
    const answers = [
      await login(admin.email, 'a-wrong-password-123'),
      await login('nobody@dailyride.test', 'a-wrong-password-123'),
      await login(inactive.email, inactive.password), // the right password of an inactive admin
    ];
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('UNAUTHORIZED');
      expect(res.body.message).toBe('Invalid email or password.');
    }
    expect(
      new Set(answers.map((r) => JSON.stringify({ ...r.body, requestId: undefined }))).size,
    ).toBe(1);
    expect(await AuditLogModel.countDocuments({ action: 'admin.login' })).toBe(0);
  });

  it.each([
    ['no body', {}],
    ['no password', { email: 'a@b.co' }],
    ['no email', { password: 'x' }],
    ['a bad email', { email: 'not-an-email', password: 'x' }],
    ['an empty password', { email: 'a@b.co', password: '' }],
    [
      'a huge password (it must not cost hashing time)',
      { email: 'a@b.co', password: 'x'.repeat(129) },
    ],
    ['an unknown field', { email: 'a@b.co', password: 'x', role: 'admin' }],
    ['a query operator for the email', { email: { $ne: '' }, password: 'x' }],
  ])('answers 422 for %s', async (_name, body) => {
    const res = await request(server).post('/api/v1/admin/auth/login').send(body);
    expect(res.status).toBe(422);
  });

  it('upgrades a password hash made with weaker settings on a successful sign-in', async () => {
    const salt = randomBytes(16);
    const weak = scryptSync(TEST_ADMIN_PASSWORD, salt, 64, { N: 2 ** 14, r: 8, p: 1 });
    const stored = ['scrypt', 2 ** 14, 8, 1, salt.toString('base64'), weak.toString('base64')].join(
      '$',
    );
    expect(needsRehash(stored)).toBe(true);
    const admin = await createTestAdmin({ permissions: [], passwordHash: stored });
    expect((await login(admin.email, admin.password)).status).toBe(200);
    const after = (await AdminModel.findById(admin.id).select('+passwordHash').lean())!;
    expect(needsRehash(after.passwordHash)).toBe(false);
    expect(await verifyPassword(admin.password, after.passwordHash)).toBe(true);
  });

  it('refuses further attempts for one email after the limit, even with the right password', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    for (let i = 0; i < ADMIN_LOGIN_ATTEMPTS; i += 1) {
      expect((await login(admin.email, `wrong-password-${String(i)}`)).status).toBe(401);
    }
    const locked = await login(admin.email, admin.password);
    expect(locked.status).toBe(429);
    expect(locked.body.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    // Another admin is not affected, and the unknown email is limited like a real one.
    const other = await createTestAdmin({ permissions: [] });
    expect((await login(other.email, other.password)).status).toBe(200);
    for (let i = 0; i < ADMIN_LOGIN_ATTEMPTS; i += 1)
      await login('ghost@dailyride.test', 'wrong-password-x');
    expect((await login('ghost@dailyride.test', 'wrong-password-x')).status).toBe(429);
  }, 60_000);

  it('limits sign-in requests per IP before looking at the body', async () => {
    server = buildApp({ AUTH_IP_LIMIT_PER_MINUTE: '2' });
    const send = () =>
      request(server).post('/api/v1/admin/auth/login').send({ email: 'a@b.co', password: 'x' });
    expect((await send()).status).toBe(401);
    expect((await send()).status).toBe(401);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('refuses with 503 and checks nothing when the counter store is down', async () => {
    const broken: RateLimiter = { consume: () => Promise.reject(new Error('redis down')) };
    server = buildApp({}, broken);
    const admin = await createTestAdmin({ permissions: [] });
    const res = await login(admin.email, admin.password);
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('redis down');
  });
});

describe('admin access tokens on the endpoints', () => {
  it('are refused when missing, malformed, signed by someone else or expired', async () => {
    expect((await listDrivers()).status).toBe(401);
    expect((await listDrivers('garbage')).status).toBe(401);
    const forged = await createAdminTokenService({ secret: 'f'.repeat(40), ttlSeconds: 900 }).sign(
      randomBytes(12).toString('hex'),
    );
    expect((await listDrivers(forged.token)).status).toBe(401);

    server = buildApp({ ADMIN_ACCESS_TTL: '1s' });
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const { body } = await login(admin.email, admin.password);
    expect(body.data.expiresInSeconds).toBe(1);
    expect((await listDrivers(body.data.accessToken)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 2200));
    expect((await listDrivers(body.data.accessToken)).status).toBe(401);
  });

  it('are not interchangeable with passenger and driver tokens', async () => {
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const adminToken = (await login(admin.email, admin.password)).body.data.accessToken as string;

    const mobile = uniqueMobile();
    await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: 'driver' });
    const user = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({
        mobile,
        app_role: 'driver',
        otp: sms.lastTo(mobile)!.otp,
        device_id: 'device-cross-0001',
      });
    const userToken = user.body.data.accessToken as string;

    expect((await listDrivers(userToken)).status).toBe(401); // a driver token on an admin endpoint
    const asUser = await request(server)
      .get('/api/v1/driver/verification-status')
      .set({ Authorization: `Bearer ${adminToken}` });
    expect(asUser.status).toBe(401); // an admin token on a driver endpoint
    expect(
      (
        await request(server)
          .get('/api/v1/users/me')
          .set({ Authorization: `Bearer ${adminToken}` })
      ).status,
    ).toBe(401);
  });

  it('stop working when the admin is deactivated, at once', async () => {
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    expect((await listDrivers(token)).status).toBe(200);
    await AdminModel.updateOne({ _id: admin.id }, { $set: { isActive: false } });
    expect((await listDrivers(token)).status).toBe(401);
  });

  it('follow the permissions of the role as they are now, not as they were at sign-in', async () => {
    const admin = await createTestAdmin({ permissions: ['drivers.read'] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    expect((await listDrivers(token)).status).toBe(200);
    await RolePermissionModel.deleteMany({ roleId: admin.roleId });
    const res = await listDrivers(token);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
    await RolePermissionModel.create({ roleId: admin.roleId, permissionKey: 'drivers.read' });
    expect((await listDrivers(token)).status).toBe(200);
  });

  it('do not say which permission is missing', async () => {
    const admin = await createTestAdmin({ permissions: ['settings.read'] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    const res = await listDrivers(token);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('drivers.read');
  });
});

describe('an admin who still has the password they were given', () => {
  it('is told to change it, and can do nothing else until then', async () => {
    const admin = await createTestAdmin({
      permissions: ['drivers.read', 'drivers.review'],
      mustChangePassword: true,
    });
    const res = await login(admin.email, admin.password);
    expect(res.status).toBe(200);
    expect(res.body.data.mustChangePassword).toBe(true);
    const token = res.body.data.accessToken as string;
    const blocked = await listDrivers(token);
    expect(blocked.status).toBe(403);
    expect(blocked.body.errors).toEqual([{ code: 'PASSWORD_CHANGE_REQUIRED' }]);
    for (const path of [
      `/api/v1/admin/drivers/${'a'.repeat(24)}`,
      `/api/v1/admin/drivers/${'a'.repeat(24)}/approve`,
      `/api/v1/admin/driver-documents/${'a'.repeat(24)}/approve`,
    ]) {
      const method = path.endsWith('approve') ? 'post' : 'get';
      expect(
        (
          await request(server)
            [method](path)
            .set({ Authorization: `Bearer ${token}` })
        ).status,
      ).toBe(403);
    }
  });

  it('changes it, gets a working token, and the old token stops working', async () => {
    const admin = await createTestAdmin({
      permissions: ['drivers.read'],
      mustChangePassword: true,
    });
    const oldToken = (await login(admin.email, admin.password)).body.data.accessToken as string;
    // The token is made in the same second as the change: wait so "older than the change" is visible.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const res = await changePassword(oldToken, {
      current_password: admin.password,
      new_password: NEW_PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(validator('ChangeAdminPasswordResponse')(res.body)).toBe(true);
    const newToken = res.body.data.accessToken as string;

    expect((await listDrivers(newToken)).status).toBe(200);
    expect((await listDrivers(oldToken)).status).toBe(401);
    expect((await login(admin.email, admin.password)).status).toBe(401); // the old password is gone
    const again = await login(admin.email, NEW_PASSWORD);
    expect(again.status).toBe(200);
    expect(again.body.data.mustChangePassword).toBe(false);

    const stored = (await AdminModel.findById(admin.id).select('+passwordHash').lean())!;
    expect(stored.mustChangePassword).toBe(false);
    expect(stored.passwordChangedAt).toBeInstanceOf(Date);
    expect(await verifyPassword(NEW_PASSWORD, stored.passwordHash)).toBe(true);
    const audit = JSON.stringify(
      await AuditLogModel.find({ action: 'admin.password_changed' }).lean(),
    );
    expect(audit).toContain(admin.id);
    expect(audit).not.toContain(NEW_PASSWORD);
    expect(audit).not.toContain(admin.password);
  }, 30_000);

  it('works for an admin who does not have to change it too', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    expect(
      (
        await changePassword(token, {
          current_password: admin.password,
          new_password: NEW_PASSWORD,
        })
      ).status,
    ).toBe(200);
  });

  it('needs the current password', async () => {
    const admin = await createTestAdmin({ permissions: [], mustChangePassword: true });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    const res = await changePassword(token, {
      current_password: 'not-the-password-1',
      new_password: NEW_PASSWORD,
    });
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([
      { path: 'current_password', message: 'The current password is not correct' },
    ]);
    expect(
      await verifyPassword(
        admin.password,
        (await AdminModel.findById(admin.id).select('+passwordHash').lean())!.passwordHash,
      ),
    ).toBe(true);
  });

  it('lists every problem with the new password and changes nothing', async () => {
    const admin = await createTestAdmin({
      permissions: [],
      mustChangePassword: true,
      email: 'ravi.shah@dailyride.test',
    });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    for (const [bad, expected] of [
      ['short', 'at least 12'],
      ['aaaaaaaaaaaaaaaa', 'too repetitive'],
      ['password12345', 'commonly used'],
      ['xx-ravi.shah-yy-1234', 'email name'],
      [admin.password, 'different from the current'],
    ] as const) {
      const res = await changePassword(token, {
        current_password: admin.password,
        new_password: bad,
      });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body.errors)).toContain(expected);
    }
    expect(
      await verifyPassword(
        admin.password,
        (await AdminModel.findById(admin.id).select('+passwordHash').lean())!.passwordHash,
      ),
    ).toBe(true);
    expect(await AuditLogModel.countDocuments({ action: 'admin.password_changed' })).toBe(0);
  }, 30_000);

  it('refuses unknown fields and missing fields', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    expect((await changePassword(token, { current_password: admin.password })).status).toBe(422);
    expect((await changePassword(token, { new_password: NEW_PASSWORD })).status).toBe(422);
    expect(
      (
        await changePassword(token, {
          current_password: admin.password,
          new_password: NEW_PASSWORD,
          isActive: true,
        })
      ).status,
    ).toBe(422);
  });

  it('needs an admin token', async () => {
    expect(
      (
        await request(server)
          .post('/api/v1/admin/auth/change-password')
          .send({ current_password: 'x', new_password: 'y' })
      ).status,
    ).toBe(401);
  });

  it('limits attempts to guess the current password with a stolen token', async () => {
    const admin = await createTestAdmin({ permissions: [] });
    const token = (await login(admin.email, admin.password)).body.data.accessToken as string;
    for (let i = 0; i < ADMIN_PASSWORD_ATTEMPTS; i += 1) {
      expect(
        (
          await changePassword(token, {
            current_password: `wrong-guess-${String(i)}`,
            new_password: NEW_PASSWORD,
          })
        ).status,
      ).toBe(422);
    }
    const locked = await changePassword(token, {
      current_password: admin.password,
      new_password: NEW_PASSWORD,
    });
    expect(locked.status).toBe(429);
    expect(locked.headers['retry-after']).toBeDefined();
    expect(await AuditLogModel.countDocuments({ action: 'admin.password_changed' })).toBe(0);
  }, 30_000);
});
