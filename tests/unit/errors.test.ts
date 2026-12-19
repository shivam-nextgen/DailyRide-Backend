import { jest } from '@jest/globals';
import express, { type Express } from 'express';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { AppError, ERROR_STATUS, type ErrorCode } from '../../src/errors/app-error.js';
import { getLogger } from '../../src/config/logger.js';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { notFound } from '../../src/middlewares/not-found.js';
import { errorBody, successBody, type ErrorBody } from '../../src/utils/response.js';

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '100b' }));
  app.post('/echo', (req, res) => {
    res.json(successBody(req.body as unknown));
  });
  app.get('/app-error', () => {
    throw new AppError('RIDE_FULL', 'This ride is full', { errors: [{ rideId: 'r1' }] });
  });
  app.get('/zod', () => {
    z.object({ mobile: z.string().min(10) }).parse({ mobile: '1' });
  });
  app.get('/unknown', () => {
    throw new Error('connect ECONNREFUSED mongodb://admin:hunter2@db.internal:27017');
  });
  app.get('/non-error', () => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    throw 'a plain string with a secret';
  });
  app.get('/async', async () => {
    await Promise.resolve();
    throw new AppError('FORBIDDEN', 'No permission');
  });
  app.get('/cause', () => {
    throw new AppError('SERVICE_UNAVAILABLE', 'Maps is unavailable', {
      cause: new Error('api key abc123 rejected'),
    });
  });
  app.get('/partial', (_req, res) => {
    res.write('partial');
    throw new Error('after headers sent');
  });
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

describe('error handling', () => {
  let consoleError: jest.SpiedFunction<ReturnType<typeof getLogger>['error']>;

  beforeEach(() => {
    consoleError = jest.spyOn(getLogger(), 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  describe('AppError status mapping', () => {
    it.each(Object.entries(ERROR_STATUS))('%s maps to HTTP %i', async (code, status) => {
      const app = express();
      app.get('/x', () => {
        throw new AppError(code as ErrorCode, 'message');
      });
      app.use(errorHandler);
      const res = await request(app).get('/x');
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ success: false, message: 'message', code, errors: [] });
    });

    it('returns code, message and details from an AppError', async () => {
      const res = await request(buildApp()).get('/app-error');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        success: false,
        message: 'This ride is full',
        code: 'RIDE_FULL',
        errors: [{ rideId: 'r1' }],
      });
    });

    it('forwards rejected promises from async handlers (Express 5)', async () => {
      const res = await request(buildApp()).get('/async');
      expect(res.status).toBe(403);
      expect((res.body as ErrorBody).code).toBe('FORBIDDEN');
    });

    it('does not expose the cause of an AppError', async () => {
      const res = await request(buildApp()).get('/cause');
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toContain('abc123');
    });
  });

  describe('validation errors', () => {
    it('maps ZodError to 422 with per-field details', async () => {
      const res = await request(buildApp()).get('/zod');
      expect(res.status).toBe(422);
      expect((res.body as ErrorBody).code).toBe('VALIDATION_ERROR');
      expect((res.body as ErrorBody).errors).toEqual([
        { path: 'mobile', message: expect.any(String) as string },
      ]);
    });
  });

  describe('framework errors', () => {
    it('maps malformed JSON to 400 BAD_REQUEST without parser details', async () => {
      const res = await request(buildApp())
        .post('/echo')
        .set('Content-Type', 'application/json')
        .send('{"a": ');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        success: false,
        message: 'Invalid request',
        code: 'BAD_REQUEST',
        errors: [],
      });
    });

    it('maps an oversized body to 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await request(buildApp())
        .post('/echo')
        .send({ blob: 'x'.repeat(500) });
      expect(res.status).toBe(413);
      expect((res.body as ErrorBody).code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  describe('unexpected errors', () => {
    it('returns a generic 500 and hides the internal message', async () => {
      const res = await request(buildApp()).get('/unknown');
      expect(res.status).toBe(500);
      expect((res.body as ErrorBody).code).toBe('INTERNAL_ERROR');
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('hunter2');
      expect(serialized).not.toContain('mongodb');
      expect(serialized).not.toContain('stack');
    });

    it('handles thrown non-Error values', async () => {
      const res = await request(buildApp()).get('/non-error');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('secret');
    });

    it('logs unexpected errors on the server', async () => {
      await request(buildApp()).get('/unknown');
      expect(consoleError).toHaveBeenCalledTimes(1);
    });

    it('does not log client errors as server failures', async () => {
      await request(buildApp()).get('/app-error');
      expect(consoleError).not.toHaveBeenCalled();
    });

    it('does not write a second response after headers were sent', async () => {
      const res = await request(buildApp())
        .get('/partial')
        .catch((err: unknown) => err);
      // The connection is aborted by Express' default handler; the JSON error body is not appended.
      const text = (res as { text?: string }).text ?? '';
      expect(text).not.toContain('INTERNAL_ERROR');
    });
  });

  describe('not found', () => {
    it('returns the standard 404 envelope from the real app', async () => {
      const res = await request(createApp()).get('/does/not/exist');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        success: false,
        message: 'Route not found',
        code: 'NOT_FOUND',
        errors: [],
      });
    });

    it('does not echo the requested path', async () => {
      const res = await request(createApp()).get('/<script>alert(1)</script>');
      expect(JSON.stringify(res.body)).not.toContain('script');
    });
  });
});

describe('response helpers', () => {
  it('builds the success envelope with a default message', () => {
    expect(successBody({ id: 1 })).toEqual({ success: true, message: 'OK', data: { id: 1 } });
  });

  it('builds the error envelope with empty details by default', () => {
    expect(errorBody('FORBIDDEN', 'No')).toEqual({
      success: false,
      message: 'No',
      code: 'FORBIDDEN',
      errors: [],
    });
  });
});
