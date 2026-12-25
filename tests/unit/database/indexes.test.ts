import { INDEX_MIGRATIONS, type IndexMigration } from '@/database/indexes/definitions.js';
import { expectedIndexes, validateMigrations } from '@/database/indexes/manager.js';

const v1 = INDEX_MIGRATIONS[0];
if (!v1) throw new Error('missing migration v1');
const all = expectedIndexes();
const find = (collection: string, name: string) =>
  all.find((def) => def.collection === collection && def.name === name);

describe('index definitions', () => {
  it('are valid', () => {
    expect(validateMigrations(INDEX_MIGRATIONS)).toEqual([]);
  });

  it('use unique names within each collection', () => {
    const ids = all.map((def) => `${def.collection}.${def.name}`);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('start at version 1, increase by one, and contain the indexes of every migration', () => {
    expect(INDEX_MIGRATIONS.map((m) => m.version)).toEqual(INDEX_MIGRATIONS.map((_m, i) => i + 1));
    // Every index created by a migration, minus the ones a later migration dropped.
    expect(all).toHaveLength(
      INDEX_MIGRATIONS.reduce((n, m) => n + m.create.length - (m.drop?.length ?? 0), 0),
    );
    expect(v1.create.length).toBeGreaterThanOrEqual(50);
  });

  describe('critical indexes', () => {
    it.each([
      // Business rules that depend on a unique index
      ['users', 'mobile_unique', { mobile: 1 }, 'one account per mobile (single-role rule)'],
      ['vehicles', 'plateNumber_unique', { plateNumber: 1 }, 'one vehicle per plate'],
      [
        'wallets',
        'userId_ownerRole_unique',
        { userId: 1, ownerRole: 1 },
        'one wallet per user per role (passenger and driver)',
      ],
      [
        'walletTransactions',
        'idempotencyKey_unique',
        { idempotencyKey: 1 },
        'no duplicate ledger entries',
      ],
      ['walletHolds', 'bookingId_unique', { bookingId: 1 }, 'one hold per booking'],
      ['capacityReservations', 'bookingId_unique', { bookingId: 1 }, 'one reservation per booking'],
      [
        'rideCapacitySegments',
        'rideId_segmentIndex_unique',
        { rideId: 1, segmentIndex: 1 },
        'one bin per ride segment',
      ],
      ['bookings', 'bookingCode_unique', { bookingCode: 1 }, 'unique booking codes'],
      ['webhookEvents', 'provider_eventId_unique', { provider: 1, eventId: 1 }, 'webhook dedupe'],
      ['payments', 'idempotencyKey_unique', { idempotencyKey: 1 }, 'payment idempotency'],
      ['payoutRequests', 'idempotencyKey_unique', { idempotencyKey: 1 }, 'payout idempotency'],
      [
        'reviews',
        'bookingId_reviewerId_unique',
        { bookingId: 1, reviewerId: 1 },
        'one review per booking and reviewer',
      ],
      ['driverProfiles', 'userId_unique', { userId: 1 }, 'one driver profile per user'],
      ['refreshTokens', 'tokenHash_unique', { tokenHash: 1 }, 'token lookup and replay detection'],
      [
        'userDevices',
        'userId_deviceId_unique',
        { userId: 1, deviceId: 1 },
        'one record per device',
      ],
      [
        'blockedUsers',
        'userId_blockedUserId_unique',
        { userId: 1, blockedUserId: 1 },
        'no duplicate blocks',
      ],
      ['appSettings', 'key_unique', { key: 1 }, 'one value per setting'],
      ['admins', 'email_unique', { email: 1 }, 'unique admin email'],
    ])('%s.%s is unique on %j (%s)', (collection, name, key, why) => {
      const def = find(collection, name);
      expect({ why, defined: def !== undefined, unique: def?.unique }).toEqual({
        why,
        defined: true,
        unique: true,
      });
      expect(Object.entries(def?.key ?? {})).toEqual(Object.entries(key)); // order matters
    });

    it.each([
      ['payments', 'gatewayOrderId_unique_sparse'],
      ['payments', 'gatewayPaymentId_unique_sparse'],
      ['refunds', 'gatewayRefundId_unique_sparse'],
      ['payoutRequests', 'gatewayPayoutId_unique_sparse'],
    ])(
      '%s.%s is unique and sparse (the field is absent until the gateway answers)',
      (collection, name) => {
        expect(find(collection, name)).toMatchObject({ unique: true, sparse: true });
      },
    );

    it.each([
      ['rides', 'routeGeometry_2dsphere', 'route.geometry'],
      ['rides', 'originLocation_2dsphere', 'origin.location'],
      ['rides', 'destinationLocation_2dsphere', 'destination.location'],
      ['serviceAreas', 'boundary_2dsphere', 'boundary'],
      ['savedPlaces', 'location_2dsphere', 'location'],
      ['rideTrackingPoints', 'location_2dsphere', 'location'],
      ['sosAlerts', 'location_2dsphere', 'location'],
    ])('%s.%s is a 2dsphere index on %s', (collection, name, field) => {
      expect(find(collection, name)?.key).toEqual({ [field]: '2dsphere' });
    });

    it('keeps the query-shaped compound indexes in the documented field order', () => {
      expect(Object.keys(find('rides', 'status_departureAt')?.key ?? {})).toEqual([
        'status',
        'departureAt',
      ]);
      expect(Object.entries(find('bookings', 'passengerId_status_createdAt')?.key ?? {})).toEqual([
        ['passengerId', 1],
        ['status', 1],
        ['createdAt', -1],
      ]);
      expect(Object.entries(find('walletTransactions', 'walletId_createdAt')?.key ?? {})).toEqual([
        ['walletId', 1],
        ['createdAt', -1],
      ]);
    });
  });

  it('allows at most one bootstrap admin through a partial unique index', () => {
    expect(find('admins', 'bootstrap_once_unique')).toMatchObject({
      unique: true,
      partialFilterExpression: { bootstrap: true },
    });
    expect(find('roles', 'name_unique')?.unique).toBe(true);
    expect(find('rolePermissions', 'roleId_permissionKey_unique')?.unique).toBe(true);
  });

  it('keeps country, state and city codes unique per parent', () => {
    expect(Object.keys(find('countries', 'countryCode_unique')?.key ?? {})).toEqual([
      'countryCode',
    ]);
    expect(Object.keys(find('states', 'countryCode_stateCode_unique')?.key ?? {})).toEqual([
      'countryCode',
      'stateCode',
    ]);
    expect(Object.keys(find('cities', 'countryCode_stateCode_cityCode_unique')?.key ?? {})).toEqual(
      ['countryCode', 'stateCode', 'cityCode'],
    );
    for (const [collection, name] of [
      ['countries', 'countryCode_unique'],
      ['states', 'countryCode_stateCode_unique'],
      ['cities', 'countryCode_stateCode_cityCode_unique'],
    ]) {
      expect(find(collection as string, name as string)?.unique).toBe(true);
    }
  });

  describe('retention safety', () => {
    it('only expires data that is safe to delete automatically', () => {
      const ttl = all
        .filter((def) => def.expireAfterSeconds !== undefined)
        .map((d) => `${d.collection}.${d.name}`);
      expect(ttl.sort()).toEqual([
        'bookingQuotes.expiresAt_ttl',
        'otpVerifications.expiresAt_ttl',
        'refreshTokens.expiresAt_ttl',
        'rideTrackingPoints.recordedAt_ttl',
      ]);
    });

    it('never expires financial, booking or audit collections', () => {
      const protectedCollections = new Set([
        'bookings',
        'wallets',
        'walletTransactions',
        'walletHolds',
        'payments',
        'refunds',
        'payoutRequests',
        'webhookEvents',
        'capacityReservations',
        'rideCapacitySegments',
        'rides',
        'auditLogs',
        'reviews',
      ]);
      const offenders = all.filter(
        (def) => protectedCollections.has(def.collection) && def.expireAfterSeconds !== undefined,
      );
      expect(offenders).toEqual([]);
    });

    it('uses a plain partial index, not a TTL, for booking expiry', () => {
      const def = find('bookings', 'expiry_pending_partial');
      expect(def?.expireAfterSeconds).toBeUndefined();
      expect(def?.partialFilterExpression).toEqual({
        status: { $in: ['pending', 'awaiting_driver'] },
      });
    });

    it('leaves tracking retention to a later migration (open decision)', () => {
      expect(find('rideTrackingPoints', 'rideId_recordedAt')?.expireAfterSeconds).toBeUndefined();
    });
  });
});

describe('validateMigrations', () => {
  const idx = (collection: string, name: string, extra: object = {}) => ({
    collection,
    name,
    key: { a: 1 as const },
    ...extra,
  });
  const migration = (
    version: number,
    create: IndexMigration['create'],
    drop?: IndexMigration['drop'],
  ): IndexMigration => ({
    version,
    description: `v${String(version)}`,
    create,
    ...(drop ? { drop } : {}),
  });

  it('rejects versions that are not strictly increasing', () => {
    expect(validateMigrations([migration(2, []), migration(1, [])])[0]).toMatch(
      /strictly increasing/,
    );
    expect(validateMigrations([migration(1, []), migration(1, [])])[0]).toMatch(
      /strictly increasing/,
    );
    expect(validateMigrations([migration(0, [])])[0]).toMatch(/strictly increasing/);
    expect(validateMigrations([migration(1.5, [])])[0]).toMatch(/strictly increasing/);
  });

  it('rejects duplicate index names, within and across migrations', () => {
    expect(validateMigrations([migration(1, [idx('c', 'x'), idx('c', 'x')])])[0]).toMatch(
      /duplicate index c\.x/,
    );
    expect(
      validateMigrations([migration(1, [idx('c', 'x')]), migration(2, [idx('c', 'x')])])[0],
    ).toMatch(/duplicate index c\.x/);
  });

  it('allows the same name in different collections', () => {
    expect(validateMigrations([migration(1, [idx('c1', 'x'), idx('c2', 'x')])])).toEqual([]);
  });

  it('allows dropping then recreating an index in a later migration', () => {
    const list = [
      migration(1, [idx('c', 'x')]),
      migration(2, [idx('c', 'x', { unique: true })], [{ collection: 'c', name: 'x' }]),
    ];
    // v2 creates x again while dropping it: the drop applies to the earlier x first.
    expect(validateMigrations(list)).toEqual([]);
    expect(expectedIndexes(list)).toEqual([idx('c', 'x', { unique: true })]);
  });

  it('rejects dropping an index no earlier migration created', () => {
    expect(validateMigrations([migration(1, [], [{ collection: 'c', name: 'ghost' }])])[0]).toMatch(
      /cannot drop c\.ghost/,
    );
  });

  it('rejects an empty key, a multi-field TTL and a redefined _id index', () => {
    expect(
      validateMigrations([migration(1, [{ collection: 'c', name: 'e', key: {} }])])[0],
    ).toMatch(/no key fields/);
    expect(
      validateMigrations([
        migration(1, [{ collection: 'c', name: 't', key: { a: 1, b: 1 }, expireAfterSeconds: 0 }]),
      ])[0],
    ).toMatch(/exactly one key field/);
    expect(validateMigrations([migration(1, [idx('c', '_id_')])])[0]).toMatch(/_id index/);
  });

  it('expectedIndexes folds creates and drops in order', () => {
    const list = [
      migration(1, [idx('c', 'a'), idx('c', 'b')]),
      migration(2, [idx('c', 'd')], [{ collection: 'c', name: 'a' }]),
    ];
    expect(
      expectedIndexes(list)
        .map((d) => d.name)
        .sort(),
    ).toEqual(['b', 'd']);
  });
});
