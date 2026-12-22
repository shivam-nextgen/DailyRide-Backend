import { jest } from '@jest/globals';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import type { ErrorBody } from '../../src/utils/response.js';

const ALLOWED = 'https://admin.dailyride.test';
const OTHER = 'https://evil.example.com';

function appWith(overrides: Record<string, string> = {}) {
  return createApp({
    env: parseEnv({ CORS_ALLOWED_ORIGINS: ALLOWED, ...overrides }),
    logger: createLogger({ level: 'silent' }),
  });
}

describe('security headers', () => {
  it('sets Helmet headers and hides the framework', async () => {
    const res = await request(appWith()).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['content-security-policy']).toBeDefined();
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('also sets security headers on error responses', async () => {
    const res = await request(appWith()).get('/missing');
    expect(res.status).toBe(404);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('CORS allowlist', () => {
  it('allows a listed origin and allows credentials', async () => {
    const res = await request(appWith()).get('/health').set('Origin', ALLOWED);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('gives no CORS headers to an unlisted origin', async () => {
    const res = await request(appWith()).get('/health').set('Origin', OTHER);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('does not allow the literal string "null" origin or a lookalike', async () => {
    for (const origin of ['null', `${ALLOWED}.evil.com`, 'http://admin.dailyride.test']) {
      const res = await request(appWith()).get('/health').set('Origin', origin);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('never answers with a wildcard origin', async () => {
    const res = await request(appWith()).get('/health').set('Origin', ALLOWED);
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('allows no browser origin when the allowlist is empty', async () => {
    const res = await request(
      createApp({ env: parseEnv({}), logger: createLogger({ level: 'silent' }) }),
    )
      .get('/health')
      .set('Origin', ALLOWED);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('does not affect requests without an Origin header (mobile apps)', async () => {
    const res = await request(appWith()).get('/health');
    expect(res.status).toBe(200);
  });

  it('answers a preflight from a listed origin with the allowed methods and headers', async () => {
    const res = await request(appWith())
      .options('/api/v1/bookings')
      .set('Origin', ALLOWED)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization, Idempotency-Key');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
    expect(res.headers['access-control-allow-headers']).toMatch(/Idempotency-Key/i);
  });

  it('gives a preflight from an unlisted origin no allow headers', async () => {
    const res = await request(appWith())
      .options('/api/v1/bookings')
      .set('Origin', OTHER)
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
  });
});

describe('body size limit', () => {
  it('rejects a body over BODY_LIMIT with the standard 413 envelope', async () => {
    const res = await request(appWith({ BODY_LIMIT: '1kb' }))
      .post('/anything')
      .send({ blob: 'x'.repeat(2048) });
    expect(res.status).toBe(413);
    expect((res.body as ErrorBody).code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('accepts a body under the limit (request continues to routing)', async () => {
    const res = await request(appWith({ BODY_LIMIT: '1kb' }))
      .post('/anything')
      .send({ ok: true });
    expect(res.status).toBe(404);
  });

  it('applies the 100kb default', async () => {
    const res = await request(appWith())
      .post('/anything')
      .send({ blob: 'x'.repeat(150 * 1024) });
    expect(res.status).toBe(413);
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await request(appWith())
      .post('/anything')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
  });
});

describe('rate limiting', () => {
  it('blocks requests over the limit with the standard 429 envelope and Retry-After', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '3' });
    for (let i = 0; i < 3; i += 1) {
      expect((await request(app).get('/missing')).status).toBe(404);
    }
    const res = await request(app).get('/missing');
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ success: false, code: 'RATE_LIMITED', errors: [] });
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.headers['ratelimit']).toBeDefined();
  });

  it('does not rate limit the health check', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '2' });
    for (let i = 0; i < 6; i += 1) {
      expect((await request(app).get('/health')).status).toBe(200);
    }
  });

  it('keeps CORS headers on a 429 so browsers can read it', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '1' });
    await request(app).get('/missing');
    const res = await request(app).get('/missing').set('Origin', ALLOWED);
    expect(res.status).toBe(429);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
  });

  it('counts a window per app instance (fresh counters)', async () => {
    const first = appWith({ RATE_LIMIT_MAX: '1' });
    await request(first).get('/missing');
    expect((await request(first).get('/missing')).status).toBe(429);
    expect((await request(appWith({ RATE_LIMIT_MAX: '1' })).get('/missing')).status).toBe(404);
  });
});

describe('trusted proxy', () => {
  let consoleError: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    // express-rate-limit reports proxy misconfiguration through console.error.
    consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it('with TRUST_PROXY=1 rate limits per client IP from X-Forwarded-For', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '1', TRUST_PROXY: '1' });
    expect((await request(app).get('/missing').set('X-Forwarded-For', '203.0.113.1')).status).toBe(
      404,
    );
    expect((await request(app).get('/missing').set('X-Forwarded-For', '203.0.113.1')).status).toBe(
      429,
    );
    expect((await request(app).get('/missing').set('X-Forwarded-For', '203.0.113.2')).status).toBe(
      404,
    );
  });

  it('with TRUST_PROXY=0 ignores a spoofed X-Forwarded-For', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '1', TRUST_PROXY: '0' });
    expect((await request(app).get('/missing').set('X-Forwarded-For', '203.0.113.1')).status).toBe(
      404,
    );
    expect((await request(app).get('/missing').set('X-Forwarded-For', '203.0.113.2')).status).toBe(
      429,
    );
  });

  it('with one trusted hop a client cannot evade the limit by prepending fake addresses', async () => {
    const app = appWith({ RATE_LIMIT_MAX: '1', TRUST_PROXY: '1' });
    // The proxy appends the real peer address last; supertest connects directly, so the
    // rightmost entry is what Express trusts.
    expect(
      (await request(app).get('/missing').set('X-Forwarded-For', '1.1.1.1, 203.0.113.9')).status,
    ).toBe(404);
    expect(
      (await request(app).get('/missing').set('X-Forwarded-For', '2.2.2.2, 203.0.113.9')).status,
    ).toBe(429);
  });
});
