/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { createRouteLimit } from '../../src/middlewares/rate-limit.js';
import { validate } from '../../src/middlewares/validate.js';
import { AppError } from '../../src/errors/app-error.js';
import { createAuthRouter, inertAuthDependencies } from '../../src/modules/auth/auth.routes.js';
import { sendOtpBodySchema, verifyOtpBodySchema } from '../../src/modules/auth/auth.validation.js';
import type { AuthService } from '../../src/modules/auth/auth.service.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../src/services/rate-limiter.js';

describe('InMemoryRateLimiter', () => {
  it('allows up to the limit, then refuses with the time left', async () => {
    let now = 1_000_000;
    const limiter = new InMemoryRateLimiter(() => now);
    const rule = { limit: 2, windowSeconds: 60 };
    expect((await limiter.consume('k', rule)).allowed).toBe(true);
    expect((await limiter.consume('k', rule)).remaining).toBe(0);
    const third = await limiter.consume('k', rule);
    expect(third).toMatchObject({ allowed: false, remaining: 0, retryAfterSeconds: 60 });
    now += 30_000;
    expect((await limiter.consume('k', rule)).retryAfterSeconds).toBe(30);
  });

  it('starts a new window after the old one ends and keeps keys apart', async () => {
    let now = 0;
    const limiter = new InMemoryRateLimiter(() => now);
    const rule = { limit: 1, windowSeconds: 10 };
    expect((await limiter.consume('a', rule)).allowed).toBe(true);
    expect((await limiter.consume('a', rule)).allowed).toBe(false);
    expect((await limiter.consume('b', rule)).allowed).toBe(true);
    now += 10_000;
    expect((await limiter.consume('a', rule)).allowed).toBe(true);
  });
});

function appWith(limiter: RateLimiter, limit = 1) {
  const app = express();
  app.use(express.json());
  app.post(
    '/x',
    createRouteLimit(limiter, { name: 't', limit, windowSeconds: 60 }),
    (_req, res) => {
      res.json({ ok: true });
    },
  );
  app.use(errorHandler);
  return app;
}

describe('createRouteLimit', () => {
  it('answers 429 with Retry-After once the limit is used up', async () => {
    const app = appWith(new InMemoryRateLimiter());
    expect((await request(app).post('/x')).status).toBe(200);
    const res = await request(app).post('/x');
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('60');
    expect(res.body).toMatchObject({ success: false, code: 'RATE_LIMITED' });
  });

  it('refuses with 503 instead of letting requests through when the counter is down', async () => {
    const broken: RateLimiter = { consume: () => Promise.reject(new Error('redis down')) };
    const res = await request(appWith(broken)).post('/x');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(JSON.stringify(res.body)).not.toContain('redis down');
  });
});

describe('Retry-After in the error handler', () => {
  it('is set only for errors that carry it', async () => {
    const app = express();
    app.get('/with', () => {
      throw new AppError('OTP_LIMIT', 'wait', { retryAfterSeconds: 42 });
    });
    app.get('/without', () => {
      throw new AppError('OTP_INVALID', 'bad');
    });
    app.use(errorHandler);
    expect((await request(app).get('/with')).headers['retry-after']).toBe('42');
    expect((await request(app).get('/without')).headers['retry-after']).toBeUndefined();
  });
});

describe('validate middleware', () => {
  it('replaces the body with the parsed value and rejects bad input with 422', async () => {
    const app = express();
    app.use(express.json());
    app.post('/v', validate({ body: sendOtpBodySchema }), (req, res) => {
      res.json(req.body);
    });
    app.use(errorHandler);
    const good = await request(app).post('/v').send({ mobile: '98765 43210', app_role: 'driver' });
    expect(good.body).toEqual({ mobile: '+919876543210', app_role: 'driver' });
    const bad = await request(app).post('/v').send({ mobile: 'abc', app_role: 'driver' });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('VALIDATION_ERROR');
  });
});

const DEVICE = 'device-0001-abcdef';

describe('auth request schemas', () => {
  const valid = { mobile: '9876543210', app_role: 'passenger' };

  it('normalises the mobile number', () => {
    expect(sendOtpBodySchema.parse(valid).mobile).toBe('+919876543210');
  });

  it('rejects unknown fields', () => {
    expect(sendOtpBodySchema.safeParse({ ...valid, device_id: 'x' }).success).toBe(false);
    expect(
      verifyOtpBodySchema.safeParse({ ...valid, otp: '123456', device_id: DEVICE, is_admin: true })
        .success,
    ).toBe(false);
  });

  it('rejects an unknown role, including an admin role', () => {
    expect(sendOtpBodySchema.safeParse({ ...valid, app_role: 'admin' }).success).toBe(false);
    expect(sendOtpBodySchema.safeParse({ mobile: valid.mobile }).success).toBe(false);
  });

  it.each(['12345', '1234567', 'abcdef', '12 456', '', 123456])('rejects the code %j', (otp) => {
    expect(verifyOtpBodySchema.safeParse({ ...valid, device_id: DEVICE, otp }).success).toBe(false);
  });

  it('keeps leading zeros of the code', () => {
    expect(verifyOtpBodySchema.parse({ ...valid, device_id: DEVICE, otp: '000123' }).otp).toBe(
      '000123',
    );
  });
});

describe('auth router wiring', () => {
  function build(service: AuthService, limit = 100) {
    const app = express();
    app.use(express.json());
    app.use(
      createAuthRouter({
        ...inertAuthDependencies(),
        service,
        limiter: new InMemoryRateLimiter(),
        ipLimitPerMinute: limit,
      }),
    );
    app.use(errorHandler);
    return app;
  }

  it('passes the normalised input to the service and returns its result', async () => {
    const calls: unknown[] = [];
    const app = build({
      requestOtp: (input) => {
        calls.push(input);
        return Promise.resolve({ expiresInSeconds: 300, resendAfterSeconds: 30 });
      },
      verifyOtp: () => Promise.reject(new Error('unused')),
    });
    const res = await request(app)
      .post('/auth/send-otp')
      .send({ mobile: '9876543210', app_role: 'passenger' });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ expiresInSeconds: 300, resendAfterSeconds: 30 });
    expect(calls).toEqual([{ mobile: '+919876543210', appRole: 'passenger' }]);
  });

  it('limits each endpoint per IP before running the service', async () => {
    let called = 0;
    const app = build(
      {
        requestOtp: () => {
          called += 1;
          return Promise.resolve({ expiresInSeconds: 1, resendAfterSeconds: 1 });
        },
        verifyOtp: () => Promise.reject(new Error('unused')),
      },
      2,
    );
    const body = { mobile: '9876543210', app_role: 'passenger' };
    await request(app).post('/auth/send-otp').send(body);
    await request(app).post('/auth/send-otp').send(body);
    const third = await request(app).post('/auth/send-otp').send(body);
    expect(third.status).toBe(429);
    expect(called).toBe(2);
  });
});
