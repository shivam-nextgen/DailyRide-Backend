import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { getEnv } from '../../src/config/env.js';
import { connectRedis, disconnectRedis } from '../../src/config/redis.js';
import { startServer, stopServer } from '../../src/server.js';
import { assertSafeTestDatabase } from '../support/database.js';
import mongoose from 'mongoose';

/**
 * E2E-layer example: the real server process wiring (real MongoDB, real Redis, a real
 * listening port) exercised over HTTP with no mocks, exactly as a mobile client would.
 */
describe('server end to end', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const env = getEnv();
    assertSafeTestDatabase(env.MONGODB_DB_NAME);
    await connectDatabase(env);
    await connectRedis(env);
    server = await startServer(0);
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(async () => {
    await stopServer(server);
    await disconnectRedis();
    await mongoose.connection.dropDatabase().catch(() => undefined);
    await disconnectDatabase();
  });

  it('serves liveness', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, message: 'OK', data: { status: 'up' } });
  });

  it('reports MongoDB and Redis ready', async () => {
    const res = await fetch(`${baseUrl}/health/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: { status: 'ready', checks: { mongodb: 'up', redis: 'up' } },
    });
  });

  it('returns the standard 404 envelope and a request ID, with security headers', async () => {
    const res = await fetch(`${baseUrl}/api/v1/does-not-exist`, {
      headers: { 'X-Request-Id': 'e2e-request-0001' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('x-request-id')).toBe('e2e-request-0001');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({
      success: false,
      message: 'Route not found',
      code: 'NOT_FOUND',
      errors: [],
    });
  });

  it('rejects malformed JSON with 400 over a real connection', async () => {
    const res = await fetch(`${baseUrl}/api/v1/anything`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    });
    expect(res.status).toBe(400);
  });

  it('serves the OpenAPI contract and Swagger UI', async () => {
    const json = await fetch(`${baseUrl}/docs.json`);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({
      openapi: '3.1.0',
      info: { title: 'Daily Ride API' },
    });
    const ui = await fetch(`${baseUrl}/docs/`);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain('swagger-ui');
  });

  it('stops accepting connections after shutdown', async () => {
    const second = await startServer(0);
    const url = `http://127.0.0.1:${String((second.address() as AddressInfo).port)}/health`;
    expect((await fetch(url)).status).toBe(200);
    await stopServer(second);
    await expect(fetch(url)).rejects.toThrow();
  });
});
