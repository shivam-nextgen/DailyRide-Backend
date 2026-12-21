/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import mongoose from 'mongoose';
import request from 'supertest';
import { connectRedis, disconnectRedis, getRedis } from '../../src/config/redis.js';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { AppError } from '../../src/errors/app-error.js';
import { OtpVerificationModel } from '../../src/modules/auth/auth.model.js';
import {
  createAuthService,
  type AuthConfig,
  type AuthService,
} from '../../src/modules/auth/auth.service.js';
import { RedisRateLimiter, type RateLimiter } from '../../src/services/rate-limiter.js';
import { FakeSmsProvider } from '../../src/services/sms/fake-sms-provider.js';
import type { SmsProvider } from '../../src/services/sms/sms-provider.js';
import { loadOpenApiFile } from '../../tools/openapi-lint.js';
import { buildTestEnv, useTestDatabase } from '../support/database.js';
import { createTestApp, uniqueMobile } from '../support/fixtures.js';

useTestDatabase();

const PREFIX = `dailyride:test:c02:${randomBytes(4).toString('hex')}:`;
const baseConfig: AuthConfig = {
  otpTtlMinutes: 5,
  maxAttempts: 3,
  resendSeconds: 30,
  sendLimitPerHour: 100,
  hashSecret: 'integration-test-otp-secret-0123456789',
};

let sms: FakeSmsProvider;
let offsetMs = 0;
const clock = { now: () => new Date(Date.now() + offsetMs) };

function service(overrides: Partial<AuthConfig> = {}, limiter?: RateLimiter): AuthService {
  return createAuthService({
    sms,
    limiter: limiter ?? new RedisRateLimiter(() => getRedis(), PREFIX),
    config: { ...baseConfig, ...overrides },
    clock,
  });
}

function code(mobile: string): string {
  const message = sms.lastTo(mobile);
  if (!message) throw new Error('No SMS was sent');
  return message.otp;
}

async function expectCode(promise: Promise<unknown>, expected: string): Promise<AppError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AppError);
  expect((error as AppError).code).toBe(expected);
  return error as AppError;
}

const rawOtps = () => mongoose.connection.db!.collection('otpVerifications');

beforeAll(async () => {
  await connectRedis(buildTestEnv());
  await applyIndexMigrations(mongoose.connection.db!);
}, 120_000); // building every index on a new database can be slow on Atlas

beforeEach(() => {
  sms = new FakeSmsProvider();
  offsetMs = 0;
});

afterAll(async () => {
  const redis = getRedis();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length > 0) await redis.del(...keys);
  await disconnectRedis();
});

describe('requestOtp', () => {
  it('sends a 6-digit code and stores only a keyed hash of it', async () => {
    const mobile = uniqueMobile();
    const result = await service().requestOtp({ mobile, appRole: 'passenger' });
    expect(result).toEqual({ expiresInSeconds: 300, resendAfterSeconds: 30 });
    const otp = code(mobile);
    expect(otp).toMatch(/^\d{6}$/);
    const docs = await rawOtps().find({ mobile }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0]!['otpHash']).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(docs[0])).not.toContain(otp);
    expect(docs[0]).toMatchObject({ isUsed: false, attempts: 0, appRole: 'passenger' });
    expect((docs[0]!['expiresAt'] as Date).getTime()).toBeGreaterThan(Date.now() + 290_000);
  });

  it('does not select the hash by default', async () => {
    const mobile = uniqueMobile();
    await service().requestOtp({ mobile, appRole: 'driver' });
    const doc = await OtpVerificationModel.findOne({ mobile }).lean();
    expect(doc).not.toBeNull();
    expect(doc).not.toHaveProperty('otpHash');
  });

  it('refuses a repeat inside the resend cooldown and says how long to wait', async () => {
    const mobile = uniqueMobile();
    const svc = service();
    await svc.requestOtp({ mobile, appRole: 'passenger' });
    const error = await expectCode(svc.requestOtp({ mobile, appRole: 'passenger' }), 'OTP_LIMIT');
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(30);
    expect(sms.outbox).toHaveLength(1);
  });

  it('allows a new code after the cooldown and the old code stops working', async () => {
    const mobile = uniqueMobile();
    const svc = service();
    await svc.requestOtp({ mobile, appRole: 'passenger' });
    const first = code(mobile);
    offsetMs = 31_000;
    await svc.requestOtp({ mobile, appRole: 'passenger' });
    const second = code(mobile);
    expect(await rawOtps().countDocuments({ mobile, isUsed: false })).toBe(1);
    if (first !== second) {
      await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp: first }), 'OTP_INVALID');
    }
    await expect(
      svc.verifyOtp({ mobile, appRole: 'passenger', otp: second }),
    ).resolves.toMatchObject({ mobile });
  });

  it('keeps numbers and roles independent', async () => {
    const mobile = uniqueMobile();
    const svc = service();
    await svc.requestOtp({ mobile, appRole: 'passenger' });
    await svc.requestOtp({ mobile, appRole: 'driver' });
    await svc.requestOtp({ mobile: uniqueMobile(), appRole: 'passenger' });
    expect(sms.outbox).toHaveLength(3);
  });

  it('limits the codes per number per hour, even when the cooldown is off', async () => {
    const mobile = uniqueMobile();
    const svc = service({ resendSeconds: 0, sendLimitPerHour: 3 });
    for (let i = 0; i < 3; i += 1) await svc.requestOtp({ mobile, appRole: 'passenger' });
    const error = await expectCode(svc.requestOtp({ mobile, appRole: 'passenger' }), 'OTP_LIMIT');
    expect(error.retryAfterSeconds).toBeGreaterThan(0);
    expect(sms.outbox).toHaveLength(3);
  });

  it('fails closed with 503 when the counter store is unavailable', async () => {
    const mobile = uniqueMobile();
    const broken: RateLimiter = { consume: () => Promise.reject(new Error('redis down')) };
    const error = await expectCode(
      service({}, broken).requestOtp({ mobile, appRole: 'passenger' }),
      'SERVICE_UNAVAILABLE',
    );
    expect(error.retryAfterSeconds).toBe(5);
    expect(sms.outbox).toHaveLength(0);
    expect(await rawOtps().countDocuments({ mobile })).toBe(0);
  });

  it('lets exactly one of many parallel requests through', async () => {
    const mobile = uniqueMobile();
    const svc = service();
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => svc.requestOtp({ mobile, appRole: 'passenger' })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect((r.reason as AppError).code).toBe('OTP_LIMIT');
    }
    expect(sms.outbox).toHaveLength(1);
    expect(await rawOtps().countDocuments({ mobile, isUsed: false })).toBe(1);
  });

  it('removes the stored code when the SMS cannot be sent, so the user can retry at once', async () => {
    const mobile = uniqueMobile();
    let fail = true;
    const flaky: SmsProvider = {
      name: 'flaky',
      sendOtp: (message, options) =>
        fail ? Promise.reject(new Error('gateway down')) : sms.sendOtp(message, options),
    };
    const svc = createAuthService({
      sms: flaky,
      limiter: new RedisRateLimiter(() => getRedis(), PREFIX),
      config: baseConfig,
      clock,
    });
    await expect(svc.requestOtp({ mobile, appRole: 'passenger' })).rejects.toThrow('gateway down');
    expect(await rawOtps().countDocuments({ mobile })).toBe(0);
    fail = false;
    await svc.requestOtp({ mobile, appRole: 'passenger' });
    expect(sms.outbox).toHaveLength(1);
  });

  it('never writes the code to the database in any field', async () => {
    const mobile = uniqueMobile();
    await service().requestOtp({ mobile, appRole: 'passenger' });
    const otp = code(mobile);
    const everything = JSON.stringify(await rawOtps().find({}).toArray());
    expect(everything).not.toContain(`"${otp}"`);
  });
});

describe('verifyOtp', () => {
  async function issued(role: 'passenger' | 'driver' = 'passenger', overrides = {}) {
    const mobile = uniqueMobile();
    const svc = service(overrides);
    await svc.requestOtp({ mobile, appRole: role });
    return { mobile, svc, otp: code(mobile) };
  }
  const wrongCode = (otp: string) => (otp === '000000' ? '000001' : '000000');

  it('accepts the right code and returns who it belongs to', async () => {
    const { mobile, svc, otp } = await issued();
    await expect(svc.verifyOtp({ mobile, appRole: 'passenger', otp })).resolves.toEqual({
      mobile,
      appRole: 'passenger',
    });
    expect(await rawOtps().countDocuments({ mobile, isUsed: true })).toBe(1);
  });

  it('works only once', async () => {
    const { mobile, svc, otp } = await issued();
    await svc.verifyOtp({ mobile, appRole: 'passenger', otp });
    await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp }), 'OTP_INVALID');
  });

  it('reports remaining attempts for a wrong code', async () => {
    const { mobile, svc, otp } = await issued();
    const error = await expectCode(
      svc.verifyOtp({ mobile, appRole: 'passenger', otp: wrongCode(otp) }),
      'OTP_INVALID',
    );
    expect(error.errors).toEqual([{ attemptsRemaining: 2 }]);
  });

  it('locks the code after the maximum number of wrong attempts, even for the right code', async () => {
    const { mobile, svc, otp } = await issued();
    await expectCode(
      svc.verifyOtp({ mobile, appRole: 'passenger', otp: wrongCode(otp) }),
      'OTP_INVALID',
    );
    await expectCode(
      svc.verifyOtp({ mobile, appRole: 'passenger', otp: wrongCode(otp) }),
      'OTP_INVALID',
    );
    await expectCode(
      svc.verifyOtp({ mobile, appRole: 'passenger', otp: wrongCode(otp) }),
      'OTP_LIMIT',
    );
    await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp }), 'OTP_INVALID');
  });

  it('rejects an expired code', async () => {
    const { mobile, svc, otp } = await issued();
    offsetMs = 5 * 60_000 + 1000;
    await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp }), 'OTP_EXPIRED');
    await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp }), 'OTP_INVALID');
  });

  it('rejects the right code for the other role and for another number', async () => {
    const { mobile, svc, otp } = await issued('passenger');
    await expectCode(svc.verifyOtp({ mobile, appRole: 'driver', otp }), 'OTP_INVALID');
    await expectCode(
      svc.verifyOtp({ mobile: uniqueMobile(), appRole: 'passenger', otp }),
      'OTP_INVALID',
    );
    await expect(svc.verifyOtp({ mobile, appRole: 'passenger', otp })).resolves.toBeDefined();
  });

  it('rejects a code that was never requested with the same error as a wrong one', async () => {
    const error = await expectCode(
      service().verifyOtp({ mobile: uniqueMobile(), appRole: 'passenger', otp: '123456' }),
      'OTP_INVALID',
    );
    expect(error.errors ?? []).toEqual([]);
  });

  it('never counts more guesses than allowed under parallel requests', async () => {
    const { mobile, svc, otp } = await issued();
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        svc.verifyOtp({ mobile, appRole: 'passenger', otp: wrongCode(otp) }),
      ),
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    const doc = await rawOtps().findOne({ mobile });
    expect(doc!['attempts']).toBeLessThanOrEqual(3);
    await expectCode(svc.verifyOtp({ mobile, appRole: 'passenger', otp }), 'OTP_INVALID');
  });

  it('lets only one of many parallel requests with the right code succeed', async () => {
    const { mobile, svc, otp } = await issued('passenger', { maxAttempts: 50 });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => svc.verifyOtp({ mobile, appRole: 'passenger', otp })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});

describe('index v6', () => {
  it('rejects a second unused code for the same number and role at the database level', async () => {
    const mobile = uniqueMobile();
    const doc = {
      mobile,
      purpose: 'login',
      appRole: 'passenger',
      otpHash: 'a'.repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 0,
      isUsed: false,
    };
    await rawOtps().insertOne({ ...doc });
    await expect(rawOtps().insertOne({ ...doc })).rejects.toMatchObject({ code: 11000 });
    await expect(rawOtps().insertOne({ ...doc, isUsed: true })).resolves.toBeDefined();
    await expect(rawOtps().insertOne({ ...doc, appRole: 'driver' })).resolves.toBeDefined();
  });
});

describe('HTTP endpoints', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const openApi = loadOpenApiFile() as any;
  const validator = (name: string) =>
    ajv.compile({ $ref: `#/components/schemas/${name}`, components: openApi.components });

  function app(env: Record<string, string> = {}) {
    return createTestApp({
      env,
      smsProvider: sms,
      rateLimiter: new RedisRateLimiter(
        () => getRedis(),
        `${PREFIX}http:${randomBytes(3).toString('hex')}:`,
      ),
    });
  }

  it('sends and verifies a code, and the responses match the OpenAPI contract', async () => {
    const server = app();
    const mobile = uniqueMobile();
    const body = { mobile, app_role: 'passenger' };
    const send = await request(server).post('/api/v1/auth/send-otp').send(body);
    expect(send.status).toBe(200);
    expect(validator('SendOtpResponse')(send.body)).toBe(true);
    const verify = await request(server)
      .post('/api/v1/auth/verify-otp')
      .send({ ...body, otp: code(mobile), device_id: 'device-http-0001' });
    expect(verify.status).toBe(200);
    expect(validator('VerifyOtpResponse')(verify.body)).toBe(true);
  });

  it('accepts a differently written number and stores the E.164 form', async () => {
    const server = app();
    const mobile = uniqueMobile();
    const local = mobile.slice(3);
    const res = await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile: `${local.slice(0, 5)} ${local.slice(5)}`, app_role: 'driver' });
    expect(res.status).toBe(200);
    expect(sms.lastTo(mobile)).toBeDefined();
  });

  it('answers 422 for invalid input and 400 for a wrong code, with the documented error shape', async () => {
    const server = app();
    const invalid = await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile: '123', app_role: 'passenger' });
    expect(invalid.status).toBe(422);
    expect(invalid.body.code).toBe('VALIDATION_ERROR');
    const extra = await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile: uniqueMobile(), app_role: 'passenger', device_id: 'x' });
    expect(extra.status).toBe(422);
    const wrong = await request(server).post('/api/v1/auth/verify-otp').send({
      mobile: uniqueMobile(),
      app_role: 'passenger',
      otp: '123456',
      device_id: 'device-http-0001',
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('OTP_INVALID');
    expect(validator('ErrorResponse')(wrong.body)).toBe(true);
  });

  it('answers 429 with Retry-After inside the resend cooldown', async () => {
    const server = app();
    const body = { mobile: uniqueMobile(), app_role: 'passenger' };
    await request(server).post('/api/v1/auth/send-otp').send(body);
    const again = await request(server).post('/api/v1/auth/send-otp').send(body);
    expect(again.status).toBe(429);
    expect(again.body.code).toBe('OTP_LIMIT');
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('limits requests per IP before looking at the body', async () => {
    const server = app({ AUTH_IP_LIMIT_PER_MINUTE: '2' });
    const send = () =>
      request(server)
        .post('/api/v1/auth/send-otp')
        .send({ mobile: uniqueMobile(), app_role: 'driver' });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const limited = await send();
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
  });

  it('prints nothing about codes in responses', async () => {
    const server = app();
    const mobile = uniqueMobile();
    const res = await request(server)
      .post('/api/v1/auth/send-otp')
      .send({ mobile, app_role: 'passenger' });
    expect(JSON.stringify(res.body)).not.toContain(code(mobile));
  });
});
