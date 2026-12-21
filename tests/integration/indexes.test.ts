import { spawnSync } from 'node:child_process';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { INDEX_MIGRATIONS, type IndexMigration } from '../../src/database/indexes/definitions.js';
import {
  applyIndexMigrations,
  expectedIndexes,
  INDEX_LEDGER_COLLECTION,
  verifyIndexes,
} from '../../src/database/indexes/manager.js';
import { assertSafeTestDatabase, useTestDatabase } from '../support/database.js';

// Building about 55 indexes on a remote cluster takes a while.
jest.setTimeout(120_000);

// The ledger and the indexes must survive between tests, so documents are not wiped automatically.
const testDb = useTestDatabase({ clearBetweenTests: false });

const db = () => {
  const handle = mongoose.connection.db;
  if (!handle) throw new Error('not connected');
  return handle;
};
const col = (name: string) => db().collection(name);
interface IndexInfo {
  name: string;
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: unknown;
}
const indexesOf = async (name: string): Promise<IndexInfo[]> =>
  (await col(name).listIndexes().toArray()) as IndexInfo[];
const duplicateKey = { code: 11000 };

describe('applying the real index definitions', () => {
  it('reports every index missing and v1 unapplied on an empty database', async () => {
    const report = await verifyIndexes(db());
    expect(report.ok).toBe(false);
    expect(report.missing).toHaveLength(expectedIndexes().length);
    expect(report.pendingVersions).toEqual(INDEX_MIGRATIONS.map((m) => m.version));
  });

  it('creates every defined index and records the version', async () => {
    const result = await applyIndexMigrations(db());
    expect(result).toEqual({
      appliedVersions: INDEX_MIGRATIONS.map((m) => m.version),
      // A later migration may drop an index an earlier one created: both are counted.
      createdIndexes: INDEX_MIGRATIONS.reduce((n, m) => n + m.create.length, 0),
      droppedIndexes: INDEX_MIGRATIONS.reduce((n, m) => n + (m.drop?.length ?? 0), 0),
    });
    expect(expectedIndexes()).toHaveLength(
      INDEX_MIGRATIONS.reduce((n, m) => n + m.create.length - (m.drop?.length ?? 0), 0),
    );
    const ledger = await col(INDEX_LEDGER_COLLECTION).find().toArray();
    expect(ledger.map((entry) => entry['_id'])).toEqual(INDEX_MIGRATIONS.map((m) => m.version));
  });

  it('verifies cleanly afterwards, with nothing missing, different or unmanaged', async () => {
    expect(await verifyIndexes(db())).toEqual({
      ok: true,
      missing: [],
      mismatched: [],
      unexpected: [],
      pendingVersions: [],
    });
  });

  it('is idempotent: applying again changes nothing', async () => {
    expect(await applyIndexMigrations(db())).toEqual({
      appliedVersions: [],
      createdIndexes: 0,
      droppedIndexes: 0,
    });
  });

  it('is safe to re-run even if the ledger entry was lost (identical indexes are no-ops)', async () => {
    await col(INDEX_LEDGER_COLLECTION).deleteMany({});
    expect((await verifyIndexes(db())).pendingVersions).toEqual(
      INDEX_MIGRATIONS.map((m) => m.version),
    );
    expect((await applyIndexMigrations(db())).appliedVersions).toEqual(
      INDEX_MIGRATIONS.map((m) => m.version),
    );
    expect((await verifyIndexes(db())).ok).toBe(true);
  });

  it('creates the index types the design depends on', async () => {
    const byName = async (collection: string) =>
      new Map((await indexesOf(collection)).map((index) => [index.name, index]));

    const users = await byName('users');
    expect(users.get('mobile_unique')).toMatchObject({ key: { mobile: 1 }, unique: true });

    const otp = await byName('otpVerifications');
    expect(otp.get('expiresAt_ttl')).toMatchObject({
      key: { expiresAt: 1 },
      expireAfterSeconds: 0,
    });

    const rides = await byName('rides');
    expect(rides.get('routeGeometry_2dsphere')?.key).toEqual({ 'route.geometry': '2dsphere' });
    expect(rides.get('driverId_departureAt_status')?.key).toEqual({
      driverId: 1,
      departureAt: 1,
      status: 1,
    });

    const payments = await byName('payments');
    expect(payments.get('gatewayOrderId_unique_sparse')).toMatchObject({
      unique: true,
      sparse: true,
    });

    const bookings = await byName('bookings');
    expect(bookings.get('expiry_pending_partial')).toMatchObject({
      partialFilterExpression: { status: { $in: ['pending', 'awaiting_driver'] } },
    });
    expect(bookings.get('expiry_pending_partial')).not.toHaveProperty('expireAfterSeconds');
  });
});

describe('the unique indexes enforce the business rules', () => {
  const insertTwice = async (collection: string, first: object, second: object) => {
    await col(collection).insertOne({ ...first });
    return col(collection).insertOne({ ...second });
  };

  it.each([
    ['users', { mobile: '+919000000001' }, 'a second account on the same mobile'],
    ['vehicles', { plateNumber: 'GJ05AB1234' }, 'a second vehicle with the same plate'],
    ['wallets', { userId: 'u1' }, 'a second wallet for one user'],
    ['walletTransactions', { idempotencyKey: 'topup:1' }, 'a duplicate ledger entry'],
    ['walletHolds', { bookingId: 'b1' }, 'a second hold for one booking'],
    ['capacityReservations', { bookingId: 'b1' }, 'a second capacity reservation for one booking'],
    ['bookings', { bookingCode: 'DR-0001' }, 'a duplicate booking code'],
    ['payments', { idempotencyKey: 'pay:1' }, 'a duplicate payment idempotency key'],
    ['payoutRequests', { idempotencyKey: 'po:1' }, 'a duplicate payout request'],
    ['driverProfiles', { userId: 'u1' }, 'a second driver profile for one user'],
    ['refreshTokens', { tokenHash: 'h1' }, 'a reused refresh token hash'],
    ['appSettings', { key: 'commissionPercent' }, 'a duplicate setting'],
    ['admins', { email: 'a@example.test' }, 'a duplicate admin email'],
  ])('%s rejects %s', async (collection, doc, _what) => {
    await expect(insertTwice(collection, doc, doc)).rejects.toMatchObject(duplicateKey);
  });

  it.each([
    ['rideCapacitySegments', { rideId: 'r1', segmentIndex: 3 }, { rideId: 'r1', segmentIndex: 4 }],
    [
      'webhookEvents',
      { provider: 'razorpay', eventId: 'e1' },
      { provider: 'razorpay', eventId: 'e2' },
    ],
    ['reviews', { bookingId: 'b1', reviewerId: 'u1' }, { bookingId: 'b1', reviewerId: 'u2' }],
    ['userDevices', { userId: 'u1', deviceId: 'd1' }, { userId: 'u1', deviceId: 'd2' }],
    ['blockedUsers', { userId: 'u1', blockedUserId: 'u2' }, { userId: 'u1', blockedUserId: 'u3' }],
  ])(
    '%s: compound uniqueness rejects the same pair but allows a different one',
    async (collection, pair, other) => {
      await col(collection).insertOne({ ...pair });
      await expect(col(collection).insertOne({ ...pair })).rejects.toMatchObject(duplicateKey);
      await expect(col(collection).insertOne({ ...other })).resolves.toBeDefined();
    },
  );

  it('sparse unique gateway ids allow many documents without one, but not duplicates', async () => {
    await col('refunds').insertMany([{ reason: 'a' }, { reason: 'b' }, { reason: 'c' }]);
    await col('refunds').insertOne({ gatewayRefundId: 'rfnd_1' });
    await expect(col('refunds').insertOne({ gatewayRefundId: 'rfnd_1' })).rejects.toMatchObject(
      duplicateKey,
    );
  });

  it('the 2dsphere index accepts valid GeoJSON and rejects invalid geometry', async () => {
    const route = {
      type: 'LineString',
      coordinates: [
        [72.83, 21.17],
        [72.9, 21.2],
      ],
    };
    await expect(col('rides').insertOne({ route: { geometry: route } })).resolves.toBeDefined();
    await expect(
      col('rides').insertOne({
        route: { geometry: { type: 'LineString', coordinates: [[200, 95]] } },
      }),
    ).rejects.toBeDefined();
    const near = await col('rides')
      .find({
        'route.geometry': {
          $near: { $geometry: { type: 'Point', coordinates: [72.84, 21.17] }, $maxDistance: 2000 },
        },
      })
      .toArray();
    expect(near).toHaveLength(1);
  });
});

describe('verification detects drift', () => {
  const probe = (
    version: number,
    create: IndexMigration['create'],
    drop?: IndexMigration['drop'],
  ): IndexMigration => ({
    version,
    description: `probe v${String(version)}`,
    create,
    ...(drop ? { drop } : {}),
  });
  const COLLECTION = 'driftProbe';
  const unique = {
    collection: COLLECTION,
    name: 'code_unique',
    key: { code: 1 as const },
    unique: true,
  };

  it('reports a missing index', async () => {
    await applyIndexMigrations(db(), [probe(100, [unique])]);
    await col(COLLECTION).dropIndex('code_unique');
    const report = await verifyIndexes(db(), [probe(100, [unique])]);
    expect(report.missing).toEqual([`${COLLECTION}.code_unique`]);
    expect(report.ok).toBe(false);
  });

  it('reports an index that exists with different options, and refuses to overwrite it', async () => {
    await col(COLLECTION).createIndex({ code: 1 }, { name: 'code_unique' }); // not unique
    const report = await verifyIndexes(db(), [probe(100, [unique])]);
    expect(report.mismatched).toHaveLength(1);
    expect(report.mismatched[0]?.index).toBe(`${COLLECTION}.code_unique`);
    expect(report.ok).toBe(false);

    // A new migration that wants the unique version must not silently drop the existing index.
    await expect(applyIndexMigrations(db(), [probe(101, [unique])])).rejects.toMatchObject({
      codeName: expect.stringMatching(/IndexOptionsConflict|IndexKeySpecsConflict/) as string,
    });
    const ledger = await col(INDEX_LEDGER_COLLECTION)
      .find({ _id: 101 as never })
      .toArray();
    expect(ledger).toEqual([]); // not recorded as applied
  });

  it('reports unmanaged indexes as a warning without failing', async () => {
    await col(COLLECTION).dropIndex('code_unique');
    await col(COLLECTION).createIndex({ code: 1 }, { name: 'code_unique', unique: true });
    await col(COLLECTION).createIndex({ other: 1 }, { name: 'handmade' });
    const report = await verifyIndexes(db(), [probe(100, [unique])]);
    expect(report.unexpected).toEqual([`${COLLECTION}.handmade`]);
    expect(report.ok).toBe(true);
  });

  it('a later migration can replace an index (drop first, then create)', async () => {
    const replaced = { ...unique, name: 'code_unique_v2' };
    const result = await applyIndexMigrations(db(), [
      probe(100, [unique]),
      probe(102, [replaced], [{ collection: COLLECTION, name: 'code_unique' }]),
    ]);
    expect(result).toMatchObject({ appliedVersions: [102], createdIndexes: 1, droppedIndexes: 1 });
    const names = (await indexesOf(COLLECTION)).map((i) => i.name);
    expect(names).toContain('code_unique_v2');
    expect(names).not.toContain('code_unique');
  });

  it('applying twice at the same time does not fail or double-record', async () => {
    const migrations = [
      probe(110, [{ collection: 'raceProbe', name: 'x', key: { x: 1 as const } }]),
    ];
    const [a, b] = await Promise.all([
      applyIndexMigrations(db(), migrations),
      applyIndexMigrations(db(), migrations),
    ]);
    expect([...a.appliedVersions, ...b.appliedVersions]).toContain(110);
    const entries = await col(INDEX_LEDGER_COLLECTION)
      .find({ _id: 110 as never })
      .toArray();
    expect(entries).toHaveLength(1);
  });

  it('refuses to apply invalid migrations', async () => {
    await expect(applyIndexMigrations(db(), [probe(2, []), probe(1, [])])).rejects.toThrow(
      /Invalid index migrations/,
    );
  });
});

describe('the db:indexes command', () => {
  // Runs the real CLI against a second throwaway database.
  const cliDb = `${testDb.name}_cli`;

  function run(command: string) {
    assertSafeTestDatabase(cliDb);
    return spawnSync(
      process.execPath,
      ['--use-system-ca', '--import', 'tsx', 'tools/db-indexes.ts', command],
      {
        env: { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  }

  afterAll(async () => {
    assertSafeTestDatabase(cliDb);
    await mongoose.connection.getClient().db(cliDb).dropDatabase();
  });

  it('verify fails (exit 1) before indexes exist, and names what is missing', () => {
    const result = run('verify');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing:    users.mobile_unique');
  });

  it('status reports the same problems but never fails', () => {
    expect(run('status').status).toBe(0);
  });

  it('apply creates the indexes (exit 0) and verify then passes', () => {
    const applied = run('apply');
    expect(applied.status).toBe(0);
    expect(applied.stdout).toContain('Applied versions 1, 2, 3');
    const verified = run('verify');
    expect(verified.status).toBe(0);
    expect(verified.stdout).toContain('Indexes verified.');
  });

  it('rejects an unknown command with exit code 2', () => {
    expect(run('explode').status).toBe(2);
  });
});
