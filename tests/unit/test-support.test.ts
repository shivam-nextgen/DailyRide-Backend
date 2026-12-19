import request from 'supertest';
import {
  assertSafeTestDatabase,
  TEST_DB_PREFIX,
  uniqueTestDatabaseName,
} from '../support/database.js';
import { createTestApp, fakeObjectId, uniqueEmail, uniqueMobile } from '../support/fixtures.js';

describe('test database safety guard', () => {
  it('accepts throwaway test database names', () => {
    expect(() => assertSafeTestDatabase(uniqueTestDatabaseName())).not.toThrow();
  });

  it.each(['dailyride', 'admin', 'production', 'test_dailyride', ''])(
    'refuses to touch "%s"',
    (name) => {
      expect(() => assertSafeTestDatabase(name)).toThrow(/Refusing to modify database/);
    },
  );

  it('refuses to run outside NODE_ENV=test', () => {
    const original = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'development';
    try {
      expect(() => assertSafeTestDatabase(`${TEST_DB_PREFIX}abc`)).toThrow(/NODE_ENV=test/);
    } finally {
      process.env['NODE_ENV'] = original;
    }
  });

  it('generates a different database name each time', () => {
    const names = new Set(Array.from({ length: 20 }, () => uniqueTestDatabaseName()));
    expect(names.size).toBe(20);
  });
});

describe('fixtures', () => {
  it('builds well-formed unique values', () => {
    expect(uniqueMobile()).toMatch(/^\+9190\d{8}$/);
    expect(uniqueMobile()).not.toBe(uniqueMobile());
    expect(uniqueEmail()).toMatch(/^user-[0-9a-f]{8}@example\.test$/);
    expect(fakeObjectId()).toMatch(/^[0-9a-f]{24}$/);
  });

  it('createTestApp applies environment overrides and needs no external services', async () => {
    const app = createTestApp({
      env: { RATE_LIMIT_MAX: '1' },
      readinessChecks: [{ name: 'fake', check: () => Promise.resolve({ ready: true }) }],
    });
    expect((await request(app).get('/missing')).status).toBe(404);
    expect((await request(app).get('/missing')).status).toBe(429);
    expect((await request(app).get('/health/ready')).status).toBe(200);
  });
});
