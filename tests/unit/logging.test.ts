import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import express from 'express';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/config/logger.js';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { createHttpLogger } from '../../src/middlewares/http-logger.js';
import {
  getRequestId,
  requestContext,
  resolveRequestId,
  runWithRequestId,
} from '../../src/middlewares/request-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type LogLine = Record<string, unknown> & {
  level: number;
  msg?: string;
  requestId?: string;
  req?: { id?: string; method?: string; path?: string };
  res?: { statusCode?: number };
};

function memoryLogger(level = 'info') {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return {
    logger: createLogger({ level, destination }),
    raw: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogLine),
  };
}

describe('request ID', () => {
  it('generates a UUID and returns it in X-Request-Id', async () => {
    const { logger } = memoryLogger();
    const res = await request(createApp({ logger })).get('/health');
    expect(res.headers['x-request-id']).toMatch(UUID);
  });

  it('propagates a well-formed client request ID', async () => {
    const { logger } = memoryLogger();
    const res = await request(createApp({ logger }))
      .get('/health')
      .set('X-Request-Id', 'client-req-12345');
    expect(res.headers['x-request-id']).toBe('client-req-12345');
  });

  it.each(['short', 'has spaces in it!', 'x'.repeat(129), '<script>alert(1)</script>'])(
    'replaces a malformed client request ID (%s)',
    async (bad) => {
      const { logger } = memoryLogger();
      const res = await request(createApp({ logger })).get('/health').set('X-Request-Id', bad);
      expect(res.headers['x-request-id']).toMatch(UUID);
    },
  );

  it('resolveRequestId handles repeated headers by using the first value', () => {
    expect(resolveRequestId(['first-valid-id', 'second-valid-id'])).toBe('first-valid-id');
  });

  it('is available to handlers and survives async boundaries', async () => {
    const app = express();
    app.use(requestContext);
    app.get('/ctx', async (_req, res) => {
      const before = getRequestId();
      await sleep(5);
      res.json({ before, after: getRequestId() });
    });
    const res = await request(app).get('/ctx').set('X-Request-Id', 'ctx-request-001');
    expect(res.body).toEqual({ before: 'ctx-request-001', after: 'ctx-request-001' });
  });

  it('keeps concurrent requests isolated', async () => {
    const app = express();
    app.use(requestContext);
    app.get('/ctx', async (_req, res) => {
      await sleep(10);
      res.json({ id: getRequestId() });
    });
    const ids = ['concurrent-aaaa', 'concurrent-bbbb', 'concurrent-cccc'];
    const results = await Promise.all(
      ids.map((id) => request(app).get('/ctx').set('X-Request-Id', id)),
    );
    expect(results.map((r) => (r.body as { id: string }).id)).toEqual(ids);
  });

  it('is undefined outside a request and settable for background jobs', () => {
    expect(getRequestId()).toBeUndefined();
    expect(runWithRequestId('job-request-001', () => getRequestId())).toBe('job-request-001');
  });
});

describe('HTTP logging', () => {
  it('logs method, path, status and the request ID, and tags the line with requestId', async () => {
    const { logger, lines } = memoryLogger();
    await request(createApp({ logger })).get('/nope').set('X-Request-Id', 'log-request-001');
    const line = lines().find((l) => l.req?.path === '/nope');
    expect(line).toBeDefined();
    expect(line?.req).toEqual({ id: 'log-request-001', method: 'GET', path: '/nope' });
    expect(line?.res).toEqual({ statusCode: 404 });
    expect(line?.level).toBe(40); // warn for 4xx
    expect(line?.requestId).toBe('log-request-001');
  });

  it('does not log the query string, headers or request body', async () => {
    const { logger, raw } = memoryLogger();
    await request(createApp({ logger }))
      .post('/nope?token=query-secret-value')
      .set('Authorization', 'Bearer header-secret-value')
      .set('Cookie', 'session=cookie-secret-value')
      .send({ password: 'body-secret-value' });
    const output = raw();
    expect(output).toContain('/nope');
    for (const secret of [
      'query-secret-value',
      'header-secret-value',
      'cookie-secret-value',
      'body-secret-value',
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  it('does not log health checks', async () => {
    const { logger, raw } = memoryLogger();
    await request(createApp({ logger })).get('/health');
    expect(raw()).toBe('');
  });
});

describe('redaction', () => {
  it('removes sensitive fields at the top level and when nested', () => {
    const { logger, raw } = memoryLogger();
    logger.info(
      {
        password: 'pw-secret-1',
        otp: '482913',
        user: { accessToken: 'at-secret-2', refreshToken: 'rt-secret-3' },
        payload: { auth: { fcmToken: 'fcm-secret-4' } },
        bankAccountNo: '123456789012',
        razorpay_signature: 'sig-secret-5',
      },
      'sensitive',
    );
    const output = raw();
    for (const secret of [
      'pw-secret-1',
      '482913',
      'at-secret-2',
      'rt-secret-3',
      'fcm-secret-4',
      '123456789012',
      'sig-secret-5',
    ]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('[REDACTED]');
  });

  it('redacts authorization and cookie headers if a request object is logged', () => {
    const { logger, raw } = memoryLogger();
    logger.info(
      { req: { headers: { authorization: 'Bearer abc-secret-6', cookie: 'sid=cookie-secret-7' } } },
      'req',
    );
    expect(raw()).not.toContain('abc-secret-6');
    expect(raw()).not.toContain('cookie-secret-7');
  });

  it('masks mobile numbers to their last four digits', () => {
    const { logger, lines } = memoryLogger();
    logger.info({ mobile: '+919876543210', user: { mobile: '+919123456789' } }, 'mobile');
    const line = lines()[0] as LogLine & { mobile: string; user: { mobile: string } };
    expect(line.mobile).toBe('*********3210');
    expect(line.user.mobile).toBe('*********6789');
  });

  it('keeps non-sensitive fields', () => {
    const { logger, lines } = memoryLogger();
    logger.info({ rideId: 'r-1', amountPaise: 2000 }, 'ok');
    expect(lines()[0]).toMatchObject({ rideId: 'r-1', amountPaise: 2000, msg: 'ok' });
  });

  it('adds requestId to application logs written inside a request context', () => {
    const { logger, lines } = memoryLogger();
    runWithRequestId('service-log-0001', () => logger.info('from a service'));
    logger.info('outside a request');
    const [inside, outside] = lines();
    expect(inside?.requestId).toBe('service-log-0001');
    expect(outside).not.toHaveProperty('requestId');
  });
});

describe('error logging', () => {
  it('logs unexpected errors at error level with the request ID', async () => {
    const { logger, lines } = memoryLogger();
    const app = express();
    app.use(requestContext);
    app.use(createHttpLogger(logger));
    app.get('/boom', () => {
      throw new Error('internal failure detail');
    });
    app.use(errorHandler);

    const res = await request(app).get('/boom').set('X-Request-Id', 'err-request-0001');

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('internal failure detail');
    const errorLine = lines().find((l) => l.msg === 'Unhandled error');
    expect(errorLine).toBeDefined();
    expect(errorLine?.level).toBe(50);
    expect(errorLine?.requestId).toBe('err-request-0001');
    expect(errorLine?.err).toMatchObject({ message: 'internal failure detail' });
  });
});
