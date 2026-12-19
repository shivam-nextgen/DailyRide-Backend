import { randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { parseEnv, type Env } from '../../src/config/env.js';

export const TEST_DB_PREFIX = 'dailyride_test_';

/** Throws unless `name` is a throwaway test database. Guards every destructive helper below. */
export function assertSafeTestDatabase(name: string): void {
  if (process.env['NODE_ENV'] !== 'test') {
    throw new Error('Test database helpers only run when NODE_ENV=test');
  }
  if (!name.startsWith(TEST_DB_PREFIX)) {
    throw new Error(
      `Refusing to modify database "${name}": test databases must start with "${TEST_DB_PREFIX}"`,
    );
  }
}

export function uniqueTestDatabaseName(): string {
  return `${TEST_DB_PREFIX}${randomBytes(6).toString('hex')}`;
}

/** Environment for tests: process.env plus NODE_ENV=test and the given overrides. */
export function buildTestEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({ ...process.env, NODE_ENV: 'test', ...overrides });
}

/** Deletes every document in every collection of the current (test) database. */
export async function clearCollections(): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Not connected to MongoDB');
  assertSafeTestDatabase(db.databaseName);
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  await Promise.all(collections.map(({ name }) => db.collection(name).deleteMany({})));
}

export interface TestDatabase {
  /** Name of this file's private database. */
  readonly name: string;
}

/**
 * Registers Jest hooks that give a test file its own MongoDB database:
 * connect before all tests, empty every collection before each test, and drop the whole
 * database afterwards. Files cannot see each other's data, so they can run in parallel.
 * Call it once at the top of a `describe` block or test file.
 */
export function useTestDatabase(options: { clearBetweenTests?: boolean } = {}): TestDatabase {
  const { clearBetweenTests = true } = options;
  const name = uniqueTestDatabaseName();

  beforeAll(async () => {
    assertSafeTestDatabase(name);
    await connectDatabase(buildTestEnv({ MONGODB_DB_NAME: name }));
  });

  if (clearBetweenTests) {
    beforeEach(async () => {
      await clearCollections();
    });
  }

  afterAll(async () => {
    try {
      assertSafeTestDatabase(name);
      await mongoose.connection.dropDatabase();
    } finally {
      await disconnectDatabase();
    }
  });

  return { name };
}
