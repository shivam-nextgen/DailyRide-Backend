import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import {
  checkDatabaseReadiness,
  connectDatabase,
  disconnectDatabase,
} from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import { loadDotEnv } from '../../src/config/load-env.js';
import { createLogger } from '../../src/config/logger.js';

// Uses MONGODB_URI from .env (or the environment), but always a dedicated test database.
loadDotEnv();
const env = parseEnv({ ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: 'dailyride_test' });
const COLLECTION = 'a07_tx_probe';

function probe() {
  return mongoose.connection.collection(COLLECTION);
}

describe('MongoDB replica set', () => {
  beforeAll(async () => {
    await connectDatabase(env);
    await probe().deleteMany({});
  });

  afterAll(async () => {
    await mongoose.connection.dropCollection(COLLECTION).catch(() => undefined);
    await disconnectDatabase();
  });

  beforeEach(async () => {
    await probe().deleteMany({});
  });

  it('connects and is a writable replica-set primary', async () => {
    expect(await checkDatabaseReadiness()).toEqual({ ready: true });
    const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
    expect(hello?.['setName']).toEqual(expect.any(String));
    expect(hello?.['isWritablePrimary']).toBe(true);
  });

  it('uses primary reads and majority write concern', () => {
    const client = mongoose.connection.getClient();
    expect(client.readPreference.mode).toBe('primary');
    expect(client.options.writeConcern?.w).toBe('majority');
  });

  it('commits a multi-document transaction', async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await probe().insertOne({ n: 1 }, { session });
        await probe().insertOne({ n: 2 }, { session });
      });
    } finally {
      await session.endSession();
    }
    expect(await probe().countDocuments()).toBe(2);
  });

  it('rolls back every write when the transaction aborts', async () => {
    const session = await mongoose.startSession();
    await expect(
      session.withTransaction(async () => {
        await probe().insertOne({ n: 1 }, { session });
        await probe().insertOne({ n: 2 }, { session });
        throw new Error('abort on purpose');
      }),
    ).rejects.toThrow('abort on purpose');
    await session.endSession();
    expect(await probe().countDocuments()).toBe(0);
  });

  it('keeps uncommitted transaction writes invisible to other readers', async () => {
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await probe().insertOne({ n: 1 }, { session });
      expect(await probe().countDocuments()).toBe(0);
      expect(await probe().countDocuments({}, { session })).toBe(1);
      await session.commitTransaction();
    } finally {
      await session.endSession();
    }
    expect(await probe().countDocuments()).toBe(1);
  });

  it('serves GET /health/ready with 200 while connected', async () => {
    const app = createApp({
      env,
      logger: createLogger({ level: 'silent' }),
      readinessChecks: [{ name: 'mongodb', check: checkDatabaseReadiness }],
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: { status: 'ready', checks: { mongodb: 'up' } } });
  });
});

describe('MongoDB connection lifecycle', () => {
  it('fails fast when the server is unreachable', async () => {
    const unreachable = parseEnv({
      ...process.env,
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:1/dailyride?replicaSet=rs0',
      MONGODB_SERVER_SELECTION_TIMEOUT_MS: '500',
    });
    const started = Date.now();
    await expect(connectDatabase(unreachable)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
    await disconnectDatabase();
  });

  it('reports not ready, and /health/ready returns 503, after disconnecting', async () => {
    await connectDatabase(env);
    await disconnectDatabase();
    expect(await checkDatabaseReadiness()).toEqual({
      ready: false,
      reason: 'MongoDB is not connected',
    });
    const app = createApp({
      env,
      logger: createLogger({ level: 'silent' }),
      readinessChecks: [{ name: 'mongodb', check: checkDatabaseReadiness }],
    });
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      errors: [{ check: 'mongodb', reason: 'MongoDB is not connected' }],
    });
  });

  it('can reconnect after a disconnect', async () => {
    await connectDatabase(env);
    expect(await checkDatabaseReadiness()).toEqual({ ready: true });
    await disconnectDatabase();
  });
});
