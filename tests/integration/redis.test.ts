import { once } from 'node:events';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { createLogger } from '../../src/config/logger.js';
import { loadDotEnv } from '../../src/config/load-env.js';
import {
  checkRedisReadiness,
  connectRedis,
  createRedisClient,
  disconnectRedis,
  getRedis,
} from '../../src/config/redis.js';

// Uses REDIS_URL from .env or the environment (default: the Docker Redis from `npm run redis:setup`).
loadDotEnv();
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const KEY = 'dailyride:test:a08';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error('Timed out waiting for condition');
}

/** TCP proxy to the real Redis so a test can cut and restore the network path. */
class RedisProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly port: number,
    private readonly target: { host: string; port: number },
  ) {}

  async start(): Promise<void> {
    this.server = createServer((client) => {
      const upstream = connect(this.target.port, this.target.host);
      this.sockets.add(client).add(upstream);
      client.pipe(upstream).pipe(client);
      for (const socket of [client, upstream]) {
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
          this.sockets.delete(socket);
          client.destroy();
          upstream.destroy();
        });
      }
    });
    this.server.listen(this.port, '127.0.0.1');
    await once(this.server, 'listening');
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.close();
      await once(server, 'close');
    }
  }
}

describe('Redis connection', () => {
  beforeAll(async () => {
    await connectRedis(env);
  });

  afterAll(async () => {
    await getRedis().del(KEY);
    await disconnectRedis();
  });

  it('connects and answers readiness checks', async () => {
    expect(getRedis().status).toBe('ready');
    expect(await checkRedisReadiness()).toEqual({ ready: true });
  });

  it('reads and writes values, with TTL support', async () => {
    const redis = getRedis();
    await redis.set(KEY, 'hello', 'EX', 30);
    expect(await redis.get(KEY)).toBe('hello');
    expect(await redis.ttl(KEY)).toBeGreaterThan(0);
  });

  it('is shared: connectRedis returns the same client', async () => {
    expect(await connectRedis(env)).toBe(getRedis());
  });

  it('adds redis to GET /health/ready', async () => {
    const app = createApp({
      env,
      logger: createLogger({ level: 'silent' }),
      readinessChecks: [{ name: 'redis', check: () => checkRedisReadiness() }],
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: { status: 'ready', checks: { redis: 'up' } } });
  });
});

describe('Redis unavailable', () => {
  it('connectRedis rejects quickly, leaves no shared client and stops retrying', async () => {
    const started = Date.now();
    await expect(connectRedis({ REDIS_URL: 'redis://127.0.0.1:1' })).rejects.toThrow(
      'Could not connect to Redis',
    );
    expect(Date.now() - started).toBeLessThan(6000);
    expect(() => getRedis()).toThrow('Redis is not connected');
    expect(await checkRedisReadiness()).toEqual({ ready: false, reason: 'Redis is not connected' });
  });

  it('GET /health/ready returns 503 naming redis', async () => {
    const app = createApp({
      env,
      logger: createLogger({ level: 'silent' }),
      readinessChecks: [{ name: 'redis', check: () => checkRedisReadiness() }],
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      errors: [{ check: 'redis', reason: 'Redis is not connected' }],
    });
  });
});

describe('Redis reconnect and shutdown', () => {
  const PROXY_PORT = 16379;
  const proxy = new RedisProxy(PROXY_PORT, { host: '127.0.0.1', port: 6379 });

  afterEach(async () => {
    await proxy.stop();
  });

  it('fails commands fast during an outage and recovers by itself afterwards', async () => {
    await proxy.start();
    const redis = createRedisClient(`redis://127.0.0.1:${String(PROXY_PORT)}`);
    try {
      await redis.connect();
      expect(await checkRedisReadiness(redis)).toEqual({ ready: true });

      // Cut the network path. Commands must fail immediately, not queue up.
      await proxy.stop();
      await waitFor(() => redis.status !== 'ready');
      const started = Date.now();
      await expect(redis.get(KEY)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1000);
      expect((await checkRedisReadiness(redis)).ready).toBe(false);

      // Restore it. The client reconnects without any manual action.
      await proxy.start();
      await waitFor(() => redis.status === 'ready');
      expect(await checkRedisReadiness(redis)).toEqual({ ready: true });
    } finally {
      redis.disconnect();
    }
  });

  it('shuts down gracefully with QUIT and reports not ready afterwards', async () => {
    await connectRedis(env);
    const redis = getRedis();
    await disconnectRedis();
    await waitFor(() => redis.status === 'end');
    expect(await checkRedisReadiness()).toEqual({ ready: false, reason: 'Redis is not connected' });
    await expect(disconnectRedis()).resolves.toBeUndefined();
  });
});
