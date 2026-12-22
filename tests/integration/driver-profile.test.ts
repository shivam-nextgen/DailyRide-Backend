/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, systemActor, type Actor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { DriverProfileModel } from '../../src/modules/driver/driver.model.js';
import { createDriverService } from '../../src/modules/driver/driver.service.js';
import { canTransition, KYC_TRANSITIONS } from '../../src/modules/driver/kyc-status.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import { KycStatus, type UserRole } from '../../src/types/enums.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c06:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const device = () => `device-${randomBytes(6).toString('hex')}`;
const ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439011', ip: '203.0.113.9' };
const OTHER_ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439022' };

const ajv = new Ajv2020({ strict: false, allErrors: true });
const openApi = loadOpenApiFile() as any;
const validator = (name: string) =>
  ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

let sms: FakeSmsProvider;
let server: ReturnType<typeof createTestApp>;

beforeAll(async () => {
  await connectRedis(buildTestEnv());
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000);

beforeEach(() => {
  sms = new FakeSmsProvider();
  server = createTestApp({
    env: {
      OTP_RESEND_SECONDS: '0',
      OTP_SEND_LIMIT_PER_HOUR: '100',
      AUTH_IP_LIMIT_PER_MINUTE: '1000',
    },
    smsProvider: sms,
    rateLimiter: new RedisRateLimiter(() => getRedis(), `${PREFIX}rl:`),
  });
});

afterAll(async () => {
  const redis = getRedis();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  await disconnectRedis();
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface Person {
  mobile: string;
  id: string;
  accessToken: string;
}

async function signUp(role: UserRole = 'driver'): Promise<Person> {
  const mobile = uniqueMobile();
  await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ mobile, app_role: role, otp: sms.lastTo(mobile)!.otp, device_id: device() });
  expect(res.status).toBe(200);
  return { mobile, id: res.body.data.user.id, accessToken: res.body.data.accessToken };
}

const auth = (p: Person) => ({ Authorization: `Bearer ${p.accessToken}` });
const putMe = (p: Person, body: object) =>
  request(server).put('/api/v1/users/me').set(auth(p)).send(body);
const register = (p: Person, body?: object) => {
  const req = request(server).post('/api/v1/driver/register').set(auth(p));
  return body ? req.send(body) : req;
};
const status = (p: Person) =>
  request(server).get('/api/v1/driver/verification-status').set(auth(p));
const rawProfile = (p: Person) =>
  collection('driverProfiles').findOne({ userId: new mongoose.Types.ObjectId(p.id) });

/** "18 years before today" as YYYY-MM-DD, moved by `dayOffset` days. Handles 29 February. */
function dobAged(years: number, dayOffset = 0): string {
  const now = new Date();
  let day = now.getUTCDate();
  if (now.getUTCMonth() === 1 && day === 29 && dayOffset === 0) day = 28;
  const date = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), day + dayOffset));
  return date.toISOString().slice(0, 10);
}

/** A driver account with a complete profile, ready to register. */
async function readyDriver(): Promise<Person> {
  const person = await signUp('driver');
  expect((await putMe(person, { name: 'Ravi Shah', dob: '1990-04-12' })).status).toBe(200);
  return person;
}

async function registeredDriver(): Promise<Person> {
  const person = await readyDriver();
  expect((await register(person)).status).toBe(201);
  return person;
}

const service = createDriverService();
const as = <T>(actor: Actor, fn: () => Promise<T>) => runWithActor(actor, fn);
const setStatus = (p: Person, kycStatus: string) =>
  collection('driverProfiles').updateOne(
    { userId: new mongoose.Types.ObjectId(p.id) },
    { $set: { kycStatus } },
  );
const transition = (p: Person, to: KycStatus, reason?: string, actor: Actor = ADMIN) =>
  as(actor, () => service.transitionKycStatus({ userId: p.id, to, reason }));

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

describe('POST /driver/register', () => {
  it('needs a valid access token', async () => {
    expect((await request(server).post('/api/v1/driver/register')).status).toBe(401);
    const bad = await request(server)
      .post('/api/v1/driver/register')
      .set({ Authorization: 'Bearer nonsense' });
    expect(bad.status).toBe(401);
  });

  it('is for the driver app only: a passenger gets 403 and no profile is created', async () => {
    const passenger = await signUp('passenger');
    await putMe(passenger, { name: 'Asha', dob: '1990-04-12' });
    const res = await register(passenger);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('FORBIDDEN');
    expect(await collection('driverProfiles').countDocuments()).toBe(0);
    expect((await status(passenger)).status).toBe(403);
  });

  it('creates the profile as incomplete, and the response matches the contract', async () => {
    const driver = await readyDriver();
    const res = await register(driver);
    expect(res.status).toBe(201);
    expect(validator('DriverProfileResponse')(res.body)).toBe(true);
    expect(res.body.data).toEqual({
      id: expect.any(String),
      kycStatus: 'incomplete',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: null,
      totalRides: 0,
      totalEarningsPaise: 0,
      cancellationStrikeCount: 0,
      createdAt: expect.any(String),
    });
    const stored = (await rawProfile(driver))!;
    expect(stored['_id'].toHexString()).toBe(res.body.data.id);
    expect(stored).toMatchObject({ kycStatus: 'incomplete', totalRides: 0, totalEarningsPaise: 0 });
    expect(stored).not.toHaveProperty('approvedBy');
  });

  it('can be repeated: it answers 200 with the same profile and creates nothing new', async () => {
    const driver = await readyDriver();
    const first = await register(driver);
    const again = await register(driver, {});
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(first.body.data);
    expect(await collection('driverProfiles').countDocuments()).toBe(1);
  });

  it('leaves an existing profile alone, whatever state it is in', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'approved');
    const res = await register(driver);
    expect(res.status).toBe(200);
    expect(res.body.data.kycStatus).toBe('approved');
    expect((await rawProfile(driver))!['kycStatus']).toBe('approved');
  });

  it('creates exactly one profile when the same driver registers many times at once', async () => {
    const driver = await readyDriver();
    const results = await Promise.all(Array.from({ length: 10 }, () => register(driver)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(9);
    expect(new Set(results.map((r) => r.body.data.id)).size).toBe(1);
    expect(await collection('driverProfiles').countDocuments()).toBe(1);
  });

  it('refuses to register until the profile has a name and a date of birth', async () => {
    const bare = await signUp('driver');
    const none = await register(bare);
    expect(none.status).toBe(422);
    expect(none.body.code).toBe('VALIDATION_ERROR');
    expect(none.body.errors.map((e: any) => e.path).sort()).toEqual(['dob', 'name']);
    expect(validator('ErrorResponse')(none.body)).toBe(true);

    await putMe(bare, { name: 'Ravi' });
    const noDob = await register(bare);
    expect(noDob.body.errors.map((e: any) => e.path)).toEqual(['dob']);

    await putMe(bare, { dob: '1990-04-12' });
    expect((await register(bare)).status).toBe(201);
  });

  it('creates nothing when the profile is incomplete', async () => {
    await register(await signUp('driver'));
    expect(await collection('driverProfiles').countDocuments()).toBe(0);
  });

  it('accepts a driver who turns 18 today and refuses one who turns 18 tomorrow', async () => {
    const today = await signUp('driver');
    await putMe(today, { name: 'Ravi', dob: dobAged(18) });
    expect((await register(today)).status).toBe(201);

    const tomorrow = await signUp('driver');
    await putMe(tomorrow, { name: 'Ravi', dob: dobAged(18, 1) });
    const refused = await register(tomorrow);
    expect(refused.status).toBe(422);
    expect(refused.body.errors).toEqual([
      { path: 'dob', message: 'Drivers must be at least 18 years old' },
    ]);
    expect(await rawProfile(tomorrow)).toBeNull();
  });

  it('accepts an adult and refuses a child', async () => {
    const adult = await signUp('driver');
    await putMe(adult, { name: 'Ravi', dob: dobAged(40) });
    expect((await register(adult)).status).toBe(201);
    const child = await signUp('driver');
    await putMe(child, { name: 'Ravi', dob: dobAged(10) });
    expect((await register(child)).status).toBe(422);
  });

  it.each([
    ['review status', { kycStatus: 'approved' }],
    ['driver id', { userId: '0'.repeat(24) }],
    ['strikes', { cancellationStrikeCount: 0 }],
    ['earnings', { totalEarningsPaise: 100000 }],
    ['approver', { approvedBy: '0'.repeat(24) }],
  ])('refuses a body that tries to set the %s', async (_name, body) => {
    const driver = await readyDriver();
    const res = await register(driver, body);
    expect(res.status).toBe(422);
    expect(await rawProfile(driver)).toBeNull();
  });

  it.each(['blocked', 'deleted'])(
    'refuses a %s account with 403 and creates nothing',
    async (accountStatus) => {
      const driver = await readyDriver();
      await collection('users').updateOne(
        { _id: new mongoose.Types.ObjectId(driver.id) },
        { $set: { status: accountStatus } },
      );
      const res = await register(driver);
      expect(res.status).toBe(403);
      expect(await rawProfile(driver)).toBeNull();
    },
  );

  it('answers 401 when the account no longer exists', async () => {
    const driver = await readyDriver();
    await collection('users').deleteOne({ _id: new mongoose.Types.ObjectId(driver.id) });
    expect((await register(driver)).status).toBe(401);
  });

  it('gives every driver their own profile', async () => {
    const a = await readyDriver();
    const b = await readyDriver();
    const [ra, rb] = [await register(a), await register(b)];
    expect(ra.body.data.id).not.toBe(rb.body.data.id);
    expect(await collection('driverProfiles').countDocuments()).toBe(2);
  });
});

describe('GET /driver/verification-status', () => {
  it('needs a valid access token', async () => {
    expect((await request(server).get('/api/v1/driver/verification-status')).status).toBe(401);
  });

  it('answers 404 until the driver has registered', async () => {
    const driver = await readyDriver();
    const res = await status(driver);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });

  it('shows the current state, and matches the contract', async () => {
    const driver = await registeredDriver();
    const res = await status(driver);
    expect(res.status).toBe(200);
    expect(validator('DriverVerificationStatusResponse')(res.body)).toBe(true);
    expect(res.body.data).toEqual({
      kycStatus: 'incomplete',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: null,
    });
  });

  it('follows the review: pending, rejected with its reason, pending again, approved', async () => {
    const driver = await registeredDriver();
    await transition(driver, 'pending', undefined, systemActor('test'));
    expect((await status(driver)).body.data.kycStatus).toBe('pending');

    await transition(driver, 'rejected', 'Licence photo is blurry');
    expect((await status(driver)).body.data).toEqual({
      kycStatus: 'rejected',
      rejectionReason: 'Licence photo is blurry',
      rejectionReasonCode: null,
      approvedAt: null,
    });

    await transition(driver, 'pending', undefined, systemActor('test'));
    expect((await status(driver)).body.data.rejectionReason).toBeNull();

    await transition(driver, 'approved');
    const approved = (await status(driver)).body.data;
    expect(approved).toMatchObject({ kycStatus: 'approved', rejectionReason: null });
    expect(new Date(approved.approvedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('shows a driver only their own status', async () => {
    const a = await registeredDriver();
    const b = await registeredDriver();
    await transition(a, 'pending', undefined, systemActor('test'));
    await transition(a, 'rejected', 'Secret reason about A');
    const res = await status(b);
    expect(res.body.data.kycStatus).toBe('incomplete');
    expect(JSON.stringify(res.body)).not.toContain('Secret reason');
  });

  it('cannot be used to change the state', async () => {
    const driver = await registeredDriver();
    for (const method of ['put', 'post', 'patch', 'delete'] as const) {
      const res = await request(server)
        [method]('/api/v1/driver/verification-status')
        .set(auth(driver))
        .send({ kycStatus: 'approved' });
      expect(res.status).toBe(404);
    }
    expect((await rawProfile(driver))!['kycStatus']).toBe('incomplete');
  });

  it('is refused for a passenger, and for a blocked driver', async () => {
    const passenger = await signUp('passenger');
    expect((await status(passenger)).status).toBe(403);
    const driver = await registeredDriver();
    await collection('users').updateOne(
      { _id: new mongoose.Types.ObjectId(driver.id) },
      { $set: { status: 'blocked' } },
    );
    expect((await status(driver)).status).toBe(403);
  });

  it('cannot be changed through the profile endpoint of the user', async () => {
    const driver = await registeredDriver();
    const res = await putMe(driver, { kycStatus: 'approved' });
    expect(res.status).toBe(422);
    expect((await rawProfile(driver))!['kycStatus']).toBe('incomplete');
  });
});

// ---------------------------------------------------------------------------------------------
// State transitions (the service that the review endpoints will call)
// ---------------------------------------------------------------------------------------------

describe('KYC state transitions', () => {
  const states = [...KycStatus.values];
  const pairs = states.flatMap((from) => states.map((to) => [from, to] as const));

  it.each(pairs)('%s -> %s', async (from, to) => {
    const driver = await registeredDriver();
    await setStatus(driver, from);
    const reason = to === 'rejected' || to === 'suspended' ? 'Because' : undefined;
    const attempt = transition(driver, to, reason);
    if (canTransition(from, to)) {
      await expect(attempt).resolves.toMatchObject({ kycStatus: to });
      expect((await rawProfile(driver))!['kycStatus']).toBe(to);
      expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(1);
    } else {
      await expect(attempt).rejects.toMatchObject({ code: 'CONFLICT' });
      expect((await rawProfile(driver))!['kycStatus']).toBe(from);
      expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(0);
    }
  });

  it('covers every arrow of the machine in the table above', () => {
    const arrows = pairs.filter(([from, to]) => canTransition(from, to));
    expect(arrows).toHaveLength(Object.values(KYC_TRANSITIONS).flat().length);
  });

  it('records who approved and when, and clears an earlier reason', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'suspended');
    await setReason(driver, 'Old reason');
    await transition(driver, 'approved');
    const stored = (await rawProfile(driver))!;
    expect(stored['approvedBy'].toHexString()).toBe(ADMIN.id);
    expect(stored['approvedAt']).toBeInstanceOf(Date);
    expect(stored).not.toHaveProperty('rejectionReason');
  });

  async function setReason(p: Person, reason: string) {
    await collection('driverProfiles').updateOne(
      { userId: new mongoose.Types.ObjectId(p.id) },
      { $set: { rejectionReason: reason } },
    );
  }

  it('stores the reason of a rejection or suspension, trimmed', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    await transition(driver, 'rejected', '  Photo is blurry  ');
    expect((await rawProfile(driver))!['rejectionReason']).toBe('Photo is blurry');
    await setStatus(driver, 'approved');
    await transition(driver, 'suspended', 'Licence expired');
    expect((await rawProfile(driver))!['rejectionReason']).toBe('Licence expired');
  });

  it.each([undefined, '', '   '])(
    'needs a reason to reject or suspend (%j) and changes nothing',
    async (reason) => {
      const pending = await registeredDriver();
      await setStatus(pending, 'pending');
      await expect(transition(pending, 'rejected', reason)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [{ path: 'reason', message: expect.any(String) }],
      });
      expect((await rawProfile(pending))!['kycStatus']).toBe('pending');

      const approved = await registeredDriver();
      await setStatus(approved, 'approved');
      await expect(transition(approved, 'suspended', reason)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
      expect((await rawProfile(approved))!['kycStatus']).toBe('approved');
      expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(0);
    },
  );

  it('limits the reason to 500 characters', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    await expect(transition(driver, 'rejected', 'a'.repeat(501))).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(transition(driver, 'rejected', 'a'.repeat(500))).resolves.toBeDefined();
  });

  it('lets only an admin approve, never a system job or a user', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    for (const actor of [systemActor('expiry-job'), { type: 'user', id: driver.id } as Actor]) {
      await expect(transition(driver, 'approved', undefined, actor)).rejects.toThrow(
        'Only an admin can approve a driver',
      );
    }
    expect((await rawProfile(driver))!['kycStatus']).toBe('pending');
  });

  it('lets a system job suspend a driver', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'approved');
    await expect(
      transition(driver, 'suspended', 'Document expired', systemActor('document-expiry')),
    ).resolves.toMatchObject({ kycStatus: 'suspended', rejectionReason: 'Document expired' });
    expect(
      await AuditLogModel.findOne({ action: 'driver.kyc_status_changed' }).lean(),
    ).toMatchObject({ actorType: 'system', actorId: 'document-expiry' });
  });

  it('refuses to run without an actor, so no change is anonymous', async () => {
    const driver = await registeredDriver();
    await expect(service.transitionKycStatus({ userId: driver.id, to: 'pending' })).rejects.toThrow(
      /No audit actor/,
    );
    expect((await rawProfile(driver))!['kycStatus']).toBe('incomplete');
  });

  it('answers NOT_FOUND for a driver who never registered', async () => {
    const driver = await readyDriver();
    await expect(
      transition(driver, 'pending', undefined, systemActor('test')),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('writes an audit entry with the old and new state, the reason and the actor', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    await transition(driver, 'rejected', 'Photo is blurry');
    const profile = (await rawProfile(driver))!;
    expect(
      await AuditLogModel.findOne({ action: 'driver.kyc_status_changed' }).lean(),
    ).toMatchObject({
      actorType: 'admin',
      actorId: ADMIN.id,
      ip: '203.0.113.9',
      entity: 'driver_profile',
      entityId: profile['_id'].toHexString(),
      oldValue: { kycStatus: 'pending' },
      newValue: { kycStatus: 'rejected', reason: 'Photo is blurry' },
    });
  });

  it('rolls the change back when the audit entry cannot be written', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(transition(driver, 'approved')).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
    const stored = (await rawProfile(driver))!;
    expect(stored['kycStatus']).toBe('pending');
    expect(stored).not.toHaveProperty('approvedBy');
    expect(stored).not.toHaveProperty('approvedAt');
  });

  it('lets exactly one of many admins deciding at the same moment win', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    const attempts = [
      ...Array.from({ length: 5 }, (_, i) =>
        transition(driver, 'approved', undefined, i % 2 ? ADMIN : OTHER_ADMIN),
      ),
      ...Array.from({ length: 5 }, () => transition(driver, 'rejected', 'No')),
    ];
    const results = await Promise.allSettled(attempts);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason.code).toBe('CONFLICT');
    }
    const winner = results.findIndex((r) => r.status === 'fulfilled') < 5 ? 'approved' : 'rejected';
    expect((await rawProfile(driver))!['kycStatus']).toBe(winner);
    expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(1);
  });

  it('answers a repeated decision with a conflict, not a second approval', async () => {
    const driver = await registeredDriver();
    await setStatus(driver, 'pending');
    await transition(driver, 'approved');
    const first = (await rawProfile(driver))!['approvedAt'];
    await expect(transition(driver, 'approved', undefined, OTHER_ADMIN)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const stored = (await rawProfile(driver))!;
    expect(stored['approvedAt']).toEqual(first);
    expect(stored['approvedBy'].toHexString()).toBe(ADMIN.id);
  });

  it('runs a whole driver life: register, submit, rejected, resubmit, approved, suspended, reactivated', async () => {
    const driver = await registeredDriver();
    const path: [KycStatus, string | undefined, Actor][] = [
      ['pending', undefined, systemActor('upload')],
      ['rejected', 'Licence unreadable', ADMIN],
      ['pending', undefined, systemActor('upload')],
      ['approved', undefined, ADMIN],
      ['suspended', 'Insurance expired', systemActor('document-expiry')],
      ['approved', undefined, OTHER_ADMIN],
    ];
    for (const [to, reason, actor] of path) {
      await expect(transition(driver, to, reason, actor)).resolves.toMatchObject({ kycStatus: to });
    }
    expect(await AuditLogModel.countDocuments({ action: 'driver.kyc_status_changed' })).toBe(6);
    expect((await rawProfile(driver))!['approvedBy'].toHexString()).toBe(OTHER_ADMIN.id);
  });
});

// ---------------------------------------------------------------------------------------------
// Data rules
// ---------------------------------------------------------------------------------------------

describe('driver profile data rules', () => {
  it('has a unique index: a second profile for a driver is impossible', async () => {
    const driver = await registeredDriver();
    const duplicate = { userId: new mongoose.Types.ObjectId(driver.id), kycStatus: 'incomplete' };
    await expect(collection('driverProfiles').insertOne({ ...duplicate })).rejects.toMatchObject({
      code: 11000,
    });
    await expect(DriverProfileModel.create({ ...duplicate } as any)).rejects.toMatchObject({
      code: 11000,
    });
    expect(await collection('driverProfiles').countDocuments()).toBe(1);
  });

  it('cannot hand a profile to another driver', async () => {
    const a = await registeredDriver();
    const b = await registeredDriver();
    await expect(
      DriverProfileModel.updateOne(
        { userId: new mongoose.Types.ObjectId(a.id) },
        { $set: { userId: new mongoose.Types.ObjectId(b.id) } },
      ).exec(),
    ).rejects.toThrow(/locked/);
    const doc = await DriverProfileModel.findOne({ userId: new mongoose.Types.ObjectId(a.id) });
    doc!.userId = new mongoose.Types.ObjectId(b.id);
    await expect(doc!.save()).rejects.toThrow();
    expect((await rawProfile(a))!['userId'].toHexString()).toBe(a.id);
  });

  it('keeps counters as whole numbers and money as whole paise', async () => {
    const driver = await registeredDriver();
    await expect(
      DriverProfileModel.updateOne(
        { userId: new mongoose.Types.ObjectId(driver.id) },
        { $set: { totalEarningsPaise: 10.5 } },
        { runValidators: true },
      ).exec(),
    ).rejects.toThrow();
    await expect(
      DriverProfileModel.updateOne(
        { userId: new mongoose.Types.ObjectId(driver.id) },
        { $set: { cancellationStrikeCount: -1 } },
        { runValidators: true },
      ).exec(),
    ).rejects.toThrow();
  });
});
