import mongoose from 'mongoose';
import type { Env } from './env.js';
import { getLogger } from './logger.js';
import type { ReadinessResult } from '../modules/health/health.routes.js';

const READINESS_TIMEOUT_MS = 2000;

let listenersAttached = false;

function attachConnectionListeners(): void {
  if (listenersAttached) return;
  listenersAttached = true;
  const { connection } = mongoose;
  connection.on('disconnected', () => getLogger().warn('MongoDB disconnected'));
  connection.on('reconnected', () => getLogger().info('MongoDB reconnected'));
  connection.on('error', (err: unknown) => getLogger().error({ err }, 'MongoDB connection error'));
}

type DatabaseEnv = Pick<
  Env,
  | 'NODE_ENV'
  | 'MONGODB_URI'
  | 'MONGODB_DB_NAME'
  | 'MONGODB_MAX_POOL_SIZE'
  | 'MONGODB_MIN_POOL_SIZE'
  | 'MONGODB_SERVER_SELECTION_TIMEOUT_MS'
>;

/**
 * Connects Mongoose to the replica set. Rejects if no server is reachable within
 * MONGODB_SERVER_SELECTION_TIMEOUT_MS so the process can fail fast at startup.
 *
 * Money and booking operations need durable, primary-only semantics, so the defaults are
 * primary reads and majority write concern.
 */
export async function connectDatabase(env: DatabaseEnv): Promise<typeof mongoose> {
  attachConnectionListeners();
  // Fail immediately when disconnected instead of queueing queries for 10 seconds.
  mongoose.set('bufferCommands', false);
  return mongoose.connect(env.MONGODB_URI, {
    dbName: env.MONGODB_DB_NAME,
    maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
    minPoolSize: env.MONGODB_MIN_POOL_SIZE,
    serverSelectionTimeoutMS: env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
    readPreference: 'primary',
    writeConcern: { w: 'majority' },
    retryWrites: true,
    // Production indexes are rolled out by versioned index migrations (B03), not at boot.
    autoIndex: env.NODE_ENV !== 'production',
  });
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
}

interface HelloResponse {
  isWritablePrimary?: boolean;
  setName?: string;
}

/** Decides readiness from a MongoDB `hello` response. Transactions need a replica set primary. */
export function evaluateHello(hello: HelloResponse): ReadinessResult {
  if (hello.setName === undefined) {
    return { ready: false, reason: 'MongoDB is not running as a replica set' };
  }
  if (hello.isWritablePrimary !== true) {
    return { ready: false, reason: 'MongoDB has no writable primary' };
  }
  return { ready: true };
}

/** Checks that MongoDB is connected and reachable as a writable replica-set primary. */
export async function checkDatabaseReadiness(): Promise<ReadinessResult> {
  const { connection } = mongoose;
  if (connection.readyState !== mongoose.ConnectionStates.connected || !connection.db) {
    return { ready: false, reason: 'MongoDB is not connected' };
  }
  try {
    const hello = await connection.db
      .admin()
      .command({ hello: 1 }, { timeoutMS: READINESS_TIMEOUT_MS });
    return evaluateHello(hello);
  } catch (err) {
    getLogger().warn({ err }, 'MongoDB readiness check failed');
    return { ready: false, reason: 'MongoDB is unreachable' };
  }
}
