/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { createAccessTokenService } from '../../src/modules/auth/access-token.js';
import { RedisRateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import type { UserRole } from '../../src/types/enums.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c05:${randomBytes(4).toString('hex')}:`;
const collection = (name: string) => mongoose.connection.db!.collection(name);
const device = () => `device-${randomBytes(6).toString('hex')}`;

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

interface Person {
  mobile: string;
  id: string;
  accessToken: string;
  refreshToken: string;
}

async function signUp(role: UserRole = 'passenger'): Promise<Person> {
  const mobile = uniqueMobile();
  await request(server).post('/api/v1/auth/send-otp').send({ mobile, app_role: role });
  const res = await request(server)
    .post('/api/v1/auth/verify-otp')
    .send({ mobile, app_role: role, otp: sms.lastTo(mobile)!.otp, device_id: device() });
  expect(res.status).toBe(200);
  return {
    mobile,
    id: res.body.data.user.id,
    accessToken: res.body.data.accessToken,
    refreshToken: res.body.data.refreshToken,
  };
}

const auth = (person: Person) => ({ Authorization: `Bearer ${person.accessToken}` });
const getMe = (person: Person) => request(server).get('/api/v1/users/me').set(auth(person));
const putMe = (person: Person, body: unknown) =>
  request(server)
    .put('/api/v1/users/me')
    .set(auth(person))
    .send(body as object);
const putLanguage = (person: Person, body: unknown) =>
  request(server)
    .put('/api/v1/users/me/language')
    .set(auth(person))
    .send(body as object);
const rawUser = (person: Person) =>
  collection('users').findOne({ _id: new mongoose.Types.ObjectId(person.id) });

describe('GET /users/me', () => {
  it('needs a valid access token', async () => {
    expect((await request(server).get('/api/v1/users/me')).status).toBe(401);
    const garbage = await request(server)
      .get('/api/v1/users/me')
      .set({ Authorization: 'Bearer nonsense' });
    expect(garbage.status).toBe(401);
    expect(garbage.body.code).toBe('UNAUTHORIZED');
  });

  it('returns the new account with empty optional fields, matching the contract', async () => {
    const person = await signUp('passenger');
    const res = await getMe(person);
    expect(res.status).toBe(200);
    expect(validator('ProfileResponse')(res.body)).toBe(true);
    expect(res.body.data).toEqual({
      id: person.id,
      role: 'passenger',
      mobile: person.mobile,
      name: null,
      email: null,
      gender: null,
      dob: null,
      language: 'en',
      profileComplete: false,
      ratingAvg: 0,
      ratingCount: 0,
      createdAt: expect.any(String),
    });
  });

  it('works for drivers too', async () => {
    const driver = await signUp('driver');
    const res = await getMe(driver);
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('driver');
  });

  it('does not expose internal fields', async () => {
    const person = await signUp();
    const keys = Object.keys((await getMe(person)).body.data);
    for (const hidden of [
      'status',
      'schemaVersion',
      '_id',
      'isMobileVerified',
      'lastLoginAt',
      '__v',
    ]) {
      expect(keys).not.toContain(hidden);
    }
  });

  it('is refused once the session has ended', async () => {
    const person = await signUp();
    await request(server).post('/api/v1/auth/logout').set(auth(person));
    expect((await getMe(person)).status).toBe(401);
  });
});

describe('PUT /users/me', () => {
  it('saves the profile and stores clean values', async () => {
    const person = await signUp();
    const res = await putMe(person, {
      name: '  Asha   Patel ',
      email: ' Asha.Patel@Example.COM ',
      gender: 'female',
      dob: '1994-08-17',
    });
    expect(res.status).toBe(200);
    expect(validator('ProfileResponse')(res.body)).toBe(true);
    expect(res.body.data).toMatchObject({
      name: 'Asha Patel',
      email: 'asha.patel@example.com',
      gender: 'female',
      dob: '1994-08-17',
      profileComplete: true,
    });
    const stored = (await rawUser(person))!;
    expect(stored['name']).toBe('Asha Patel');
    expect(stored['email']).toBe('asha.patel@example.com');
    expect(stored['dob']).toEqual(new Date('1994-08-17T00:00:00.000Z'));
    expect((await getMe(person)).body.data).toEqual(res.body.data);
  });

  it('accepts a Gujarati name', async () => {
    const person = await signUp();
    const res = await putMe(person, { name: 'આશા પટેલ' });
    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('આશા પટેલ');
  });

  it('changes only the fields that are sent', async () => {
    const person = await signUp();
    await putMe(person, { name: 'Asha', email: 'a@b.co', gender: 'female', dob: '1994-08-17' });
    const res = await putMe(person, { name: 'Asha P' });
    expect(res.body.data).toMatchObject({
      name: 'Asha P',
      email: 'a@b.co',
      gender: 'female',
      dob: '1994-08-17',
    });
  });

  it('clears email, gender and dob with null, but never the name', async () => {
    const person = await signUp();
    await putMe(person, { name: 'Asha', email: 'a@b.co', gender: 'female', dob: '1994-08-17' });
    const cleared = await putMe(person, { email: null, gender: null, dob: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data).toMatchObject({
      name: 'Asha',
      email: null,
      gender: null,
      dob: null,
      profileComplete: true,
    });
    const stored = (await rawUser(person))!;
    expect(stored).not.toHaveProperty('email');
    expect(stored).not.toHaveProperty('gender');
    expect(stored).not.toHaveProperty('dob');
    const noName = await putMe(person, { name: null });
    expect(noName.status).toBe(422);
    expect((await getMe(person)).body.data.name).toBe('Asha');
  });

  it('moves updatedAt and keeps createdAt', async () => {
    const person = await signUp();
    const before = (await rawUser(person))!;
    await new Promise((resolve) => setTimeout(resolve, 15));
    await putMe(person, { name: 'Asha' });
    const after = (await rawUser(person))!;
    expect(after['createdAt']).toEqual(before['createdAt']);
    expect(after['updatedAt'].getTime()).toBeGreaterThan(before['updatedAt'].getTime());
  });

  it('is reflected in the next sign-in as a complete profile', async () => {
    const person = await signUp();
    await putMe(person, { name: 'Asha' });
    await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile: person.mobile, app_role: 'passenger' });
    const again = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({
        mobile: person.mobile,
        app_role: 'passenger',
        otp: sms.lastTo(person.mobile)!.otp,
        device_id: device(),
      });
    expect(again.body.data.profileComplete).toBe(true);
    expect(again.body.data.user.name).toBe('Asha');
  });

  it.each([
    ['an empty body', {}],
    ['an empty name', { name: '' }],
    ['a name that is only spaces', { name: '    ' }],
    ['a name with a line break', { name: 'Asha\nPatel' }],
    ['a name longer than 100 characters', { name: 'a'.repeat(101) }],
    ['a bad email', { email: 'not-an-email' }],
    ['an unknown gender', { gender: 'robot' }],
    ['a date of birth in the future', { dob: '2999-01-01' }],
    ['a date of birth that is not a real day', { dob: '1994-02-30' }],
    ['a date of birth in the wrong format', { dob: '17/08/1994' }],
    ['a date of birth before 1900', { dob: '1850-01-01' }],
  ])('answers 422 for %s and changes nothing', async (_name, body) => {
    const person = await signUp();
    await putMe(person, { name: 'Original', email: 'o@b.co' });
    const before = (await rawUser(person))!;
    const res = await putMe(person, body);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(validator('ErrorResponse')(res.body)).toBe(true);
    expect(await rawUser(person)).toEqual(before);
  });

  it('does not echo rejected input back in the error', async () => {
    const person = await signUp();
    const secret = 'zzz-private-value-zzz';
    const res = await putMe(person, { email: secret });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).not.toContain(secret);
  });

  it.each([
    ['role', { role: 'driver' }],
    ['mobile', { mobile: '+919999999999' }],
    ['status', { status: 'blocked' }],
    ['id', { id: '0'.repeat(24) }],
    ['user id', { userId: '0'.repeat(24) }],
    ['rating', { ratingAvg: 5 }],
    ['verification flag', { isMobileVerified: false }],
    ['language (it has its own endpoint)', { language: 'hi' }],
  ])('refuses to set the %s here and changes nothing', async (_name, extra) => {
    const person = await signUp('passenger');
    const before = (await rawUser(person))!;
    const res = await putMe(person, { name: 'Asha', ...extra });
    expect(res.status).toBe(422);
    expect(await rawUser(person)).toEqual(before);
  });

  it.each([
    ['name', { name: { $ne: null } }],
    ['email', { email: { $gt: '' } }],
    ['gender', { gender: { $in: ['male'] } }],
    ['dob', { dob: { $lt: '2999-01-01' } }],
  ])('refuses a query operator in place of the %s', async (_field, body) => {
    const person = await signUp();
    const before = (await rawUser(person))!;
    expect((await putMe(person, body)).status).toBe(422);
    expect(await rawUser(person)).toEqual(before);
  });

  it('needs a valid access token', async () => {
    const res = await request(server).put('/api/v1/users/me').send({ name: 'Asha' });
    expect(res.status).toBe(401);
  });

  it('keeps every field when many different fields are updated at once', async () => {
    const person = await signUp();
    const results = await Promise.all([
      putMe(person, { name: 'Asha' }),
      putMe(person, { email: 'a@b.co' }),
      putMe(person, { gender: 'female' }),
      putMe(person, { dob: '1994-08-17' }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await getMe(person)).body.data).toMatchObject({
      name: 'Asha',
      email: 'a@b.co',
      gender: 'female',
      dob: '1994-08-17',
    });
  });

  it('ends with one of the submitted values when the same field is updated at once', async () => {
    const person = await signUp();
    const names = Array.from({ length: 10 }, (_, i) => `Name ${String(i)}`);
    const results = await Promise.all(names.map((name) => putMe(person, { name })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(names).toContain((await getMe(person)).body.data.name);
  });

  it('never changes the role or the mobile number', async () => {
    const person = await signUp('driver');
    await putMe(person, { name: 'Asha', email: 'a@b.co', gender: 'male', dob: '1990-01-01' });
    await putLanguage(person, { language: 'gu' });
    const stored = (await rawUser(person))!;
    expect(stored['role']).toBe('driver');
    expect(stored['mobile']).toBe(person.mobile);
    expect(stored['status']).toBe('active');
  });
});

describe('PUT /users/me/language', () => {
  it('changes the language and returns the profile', async () => {
    const person = await signUp();
    const res = await putLanguage(person, { language: 'gu' });
    expect(res.status).toBe(200);
    expect(validator('ProfileResponse')(res.body)).toBe(true);
    expect(res.body.data.language).toBe('gu');
    expect((await rawUser(person))!['language']).toBe('gu');
    expect((await getMe(person)).body.data.language).toBe('gu');
  });

  it.each([['hi'], ['en'], ['gu']])('accepts %s', async (language) => {
    const person = await signUp('driver');
    expect((await putLanguage(person, { language })).body.data.language).toBe(language);
  });

  it.each([
    ['an unknown language', { language: 'fr' }],
    ['no language', {}],
    ['a different type', { language: ['en'] }],
    ['an extra field', { language: 'en', name: 'x' }],
  ])('answers 422 for %s', async (_name, body) => {
    const person = await signUp();
    const res = await putLanguage(person, body);
    expect(res.status).toBe(422);
    expect((await rawUser(person))!['language']).toBe('en');
  });

  it('needs a valid access token', async () => {
    const res = await request(server).put('/api/v1/users/me/language').send({ language: 'hi' });
    expect(res.status).toBe(401);
  });
});

describe('ownership', () => {
  it('shows and changes only the owner of the access token', async () => {
    const asha = await signUp('passenger');
    const ravi = await signUp('driver');
    await putMe(asha, { name: 'Asha', email: 'asha@b.co' });
    await putMe(ravi, { name: 'Ravi', email: 'ravi@b.co' });
    await putLanguage(ravi, { language: 'hi' });

    const a = (await getMe(asha)).body.data;
    const r = (await getMe(ravi)).body.data;
    expect(a).toMatchObject({ id: asha.id, mobile: asha.mobile, name: 'Asha', language: 'en' });
    expect(r).toMatchObject({ id: ravi.id, mobile: ravi.mobile, name: 'Ravi', language: 'hi' });

    // Asha changes her own profile, Ravi's does not move.
    const beforeRavi = (await rawUser(ravi))!;
    await putMe(asha, { name: 'Asha P', gender: 'female' });
    await putLanguage(asha, { language: 'gu' });
    expect(await rawUser(ravi)).toEqual(beforeRavi);
  });

  it('has no way to address another person: no id in the path, and an id in the body is refused', async () => {
    const asha = await signUp();
    const ravi = await signUp('driver');
    const byPath = await request(server).get(`/api/v1/users/${ravi.id}`).set(auth(asha));
    expect(byPath.status).toBe(404);
    const putPath = await request(server)
      .put(`/api/v1/users/${ravi.id}`)
      .set(auth(asha))
      .send({ name: 'Hacked' });
    expect(putPath.status).toBe(404);
    const byBody = await putMe(asha, { id: ravi.id, name: 'Hacked' });
    expect(byBody.status).toBe(422);
    expect((await getMe(ravi)).body.data.name).toBeNull();
  });

  it('uses the account in the token even if the body names a different one', async () => {
    const asha = await signUp();
    const ravi = await signUp('driver');
    const res = await putMe(asha, { name: 'Only Asha' });
    expect(res.body.data.id).toBe(asha.id);
    expect((await getMe(ravi)).body.data.name).toBeNull();
  });

  it('refuses an access token for an account that is no longer active', async () => {
    const person = await signUp();
    for (const status of ['blocked', 'deleted']) {
      await collection('users').updateOne(
        { _id: new mongoose.Types.ObjectId(person.id) },
        { $set: { status } },
      );
      for (const attempt of [
        getMe(person),
        putMe(person, { name: 'Late' }),
        putLanguage(person, { language: 'hi' }),
      ]) {
        const res = await attempt;
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('FORBIDDEN');
      }
    }
    expect((await rawUser(person))!['name']).toBeUndefined();
    expect((await rawUser(person))!['language']).toBe('en');
  });

  it('answers 401 when the account no longer exists', async () => {
    const person = await signUp();
    await collection('users').deleteOne({ _id: new mongoose.Types.ObjectId(person.id) });
    expect((await getMe(person)).status).toBe(401);
    expect((await putMe(person, { name: 'Ghost' })).status).toBe(401);
  });

  it('refuses a token signed with another secret even if it names a real user', async () => {
    const person = await signUp();
    const forged = await createAccessTokenService({
      secret: 'forged-secret-forged-secret-forged-secret',
      ttlSeconds: 900,
    }).sign({
      userId: person.id,
      role: 'passenger',
      sessionId: randomBytes(12).toString('hex'),
    });
    const res = await request(server)
      .get('/api/v1/users/me')
      .set({ Authorization: `Bearer ${forged.token}` });
    expect(res.status).toBe(401);
  });
});
