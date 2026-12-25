import { spawnSync } from 'node:child_process';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, type Actor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { seedCatalog } from '../../src/modules/catalog/catalog.seed.js';
import * as catalog from '../../src/modules/catalog/catalog.service.js';
import { CityConfigModel } from '../../src/modules/city-config/city-config.model.js';
import { seedCityConfigs } from '../../src/modules/city-config/city-config.seed.js';
import * as configs from '../../src/modules/city-config/city-config.service.js';
import { applyBasisPoints, paise } from '../../src/utils/money.js';
import { assertSafeTestDatabase, useTestDatabase } from '../support/database.js';

jest.setTimeout(180_000);

const testDb = useTestDatabase();
beforeAll(async () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error('not connected');
  await applyIndexMigrations(db);
});

const ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439011', ip: '203.0.113.9' };
const asAdmin = <T>(work: () => Promise<T>): Promise<T> => runWithActor(ADMIN, work);

const suratCity = async () => {
  await seedCatalog();
  return catalog.getCityByCode('IN', 'GJ', 'SUR');
};
const configuredSurat = async () => {
  const city = await suratCity();
  const config = await asAdmin(() => configs.createInitialCityConfig({ cityId: city.id }));
  return { city, config };
};
const publish = (cityId: string, patch: object, reason = 'Pricing review', extra: object = {}) =>
  asAdmin(() => configs.publishCityConfig(cityId, { patch, reason, ...extra }));
const activeCount = (cityId: string) =>
  CityConfigModel.countDocuments({ cityId, status: 'active' });

describe('the first configuration of a city', () => {
  it('is created from the defaults and stored in the database', async () => {
    const { city, config } = await configuredSurat();
    expect(config).toMatchObject({
      cityId: city.id,
      cityCode: 'SUR',
      version: 1,
      status: 'active',
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      commissionPercent: 5,
      commissionBasisPoints: 500,
      minFarePaise: 2000,
      maxDetourMeters: null,
      effectiveMaxDetourMeters: 0,
      reason: 'Initial configuration',
    });
    expect(config.vehicles['CAR']?.enabled).toBe(true);
    expect(config.vehicles['BIKE']?.enabled).toBe(false);

    // The numbers really are in the database, in the units the arithmetic uses.
    const raw = await mongoose.connection
      .collection('cityConfigs')
      .findOne({ cityId: new mongoose.Types.ObjectId(city.id) });
    expect(raw).toMatchObject({
      commissionBasisPoints: 500,
      minFarePaise: 2000,
      maxDetourMeters: null,
      version: 1,
      schemaVersion: 1,
    });
  });

  it('records who created it, without any secrets', async () => {
    const { config } = await configuredSurat();
    const entry = await AuditLogModel.findOne({ action: 'city_config.created' }).lean();
    expect(entry).toMatchObject({
      actorType: 'admin',
      actorId: ADMIN.id,
      entity: 'city_config',
      entityId: config.id,
      newValue: { city: 'IN-GJ-SUR', version: 1, commissionPercent: 5, minFarePaise: 2000 },
    });
  });

  it('accepts overrides on top of the defaults', async () => {
    const city = await suratCity();
    const config = await asAdmin(() =>
      configs.createInitialCityConfig({
        cityId: city.id,
        reason: 'Pilot with higher commission',
        values: {
          commissionPercent: 8,
          minFarePaise: 3000,
          maxDetourMeters: 4000,
          vehicles: { BIKE: { enabled: true } },
        },
      }),
    );
    expect(config).toMatchObject({
      commissionPercent: 8,
      minFarePaise: 3000,
      maxDetourMeters: 4000,
      effectiveMaxDetourMeters: 4000,
    });
    expect(config.vehicles['BIKE']?.enabled).toBe(true);
    expect(config.reason).toBe('Pilot with higher commission');
  });

  it('refuses a second initial configuration, an unknown city and invalid overrides', async () => {
    const city = await suratCity();
    await asAdmin(() => configs.createInitialCityConfig({ cityId: city.id }));
    await expect(
      asAdmin(() => configs.createInitialCityConfig({ cityId: city.id })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      asAdmin(() => configs.createInitialCityConfig({ cityId: '507f1f77bcf86cd799439099' })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', errors: [{ path: 'cityId' }] });
    expect(await CityConfigModel.countDocuments()).toBe(1);
  });

  it('rejects invalid overrides before storing anything', async () => {
    const city = await suratCity();
    await expect(
      asAdmin(() =>
        configs.createInitialCityConfig({ cityId: city.id, values: { commissionPercent: 99 } }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', errors: [{ path: 'commissionPercent' }] });
    expect(await CityConfigModel.countDocuments()).toBe(0);
  });

  it('needs everything given explicitly for a country without defaults', async () => {
    await seedCatalog();
    await asAdmin(async () => {
      await catalog.createCountry({
        countryCode: 'AE',
        name: 'United Arab Emirates',
        status: 'active',
      });
      await catalog.createState({
        countryCode: 'AE',
        stateCode: 'DU',
        name: 'Dubai',
        status: 'active',
      });
    });
    const dubai = await asAdmin(() =>
      catalog.createCity({
        countryCode: 'AE',
        stateCode: 'DU',
        cityCode: 'DXB',
        name: 'Dubai',
        status: 'active',
      }),
    );
    await expect(
      asAdmin(() => configs.createInitialCityConfig({ cityId: dubai.id })),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const config = await asAdmin(() =>
      configs.createInitialCityConfig({
        cityId: dubai.id,
        values: { timezone: 'Asia/Dubai', currency: 'INR' }, // the only currency supported so far
      }),
    ).catch((error: unknown) => error);
    // Defaults do not exist for AE, so even a partial set of overrides is refused.
    expect(config).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('refuses to write without an audit actor, and stores nothing', async () => {
    const city = await suratCity();
    await expect(configs.createInitialCityConfig({ cityId: city.id })).rejects.toThrow(
      /No audit actor/,
    );
    expect(await CityConfigModel.countDocuments()).toBe(0);
  });

  it('rolls everything back when the audit entry cannot be written', async () => {
    const city = await suratCity();
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(
        asAdmin(() => configs.createInitialCityConfig({ cityId: city.id })),
      ).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
    expect(await CityConfigModel.countDocuments()).toBe(0);
  });
});

describe('reading the configuration', () => {
  it('returns what is in the database right now, not a constant in the code', async () => {
    const { city } = await configuredSurat();
    expect((await configs.getActiveCityConfig(city.id)).commissionPercent).toBe(5);

    // Change the stored numbers behind the application's back: the next read must reflect them.
    await mongoose.connection
      .collection('cityConfigs')
      .updateOne(
        { cityId: new mongoose.Types.ObjectId(city.id), status: 'active' },
        { $set: { commissionBasisPoints: 800, minFarePaise: 4500 } },
      );

    const read = await configs.getActiveCityConfig(city.id);
    expect(read).toMatchObject({
      commissionPercent: 8,
      commissionBasisPoints: 800,
      minFarePaise: 4500,
    });
  });

  it('fails closed for a city with no configuration, an unknown city and a malformed id', async () => {
    const city = await suratCity();
    for (const id of [city.id, '507f1f77bcf86cd799439099', 'nope', '']) {
      await expect(configs.getActiveCityConfig(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(publish(city.id, { commissionPercent: 6 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('changing the configuration (publishing a version)', () => {
  it('a new commission and minimum fare take effect as a new version, and history is kept', async () => {
    const { city } = await configuredSurat();
    const { config, changed } = await publish(
      city.id,
      { commissionPercent: 7.5, minFarePaise: 2500 },
      'Summer pricing',
    );

    expect(changed).toBe(true);
    expect(config).toMatchObject({
      version: 2,
      status: 'active',
      commissionPercent: 7.5,
      commissionBasisPoints: 750,
      minFarePaise: 2500,
      reason: 'Summer pricing',
    });
    expect(await configs.getActiveCityConfig(city.id)).toMatchObject({ version: 2 });

    const old = await configs.getCityConfigVersion(city.id, 1);
    expect(old).toMatchObject({ status: 'retired', commissionPercent: 5, minFarePaise: 2000 });
    expect(old.effectiveTo).toBeInstanceOf(Date);
    expect(await activeCount(city.id)).toBe(1);
  });

  it('the stored rates drive the arithmetic: 5% of 20 rupees is 1 rupee, 7.5% is 1.50', async () => {
    const { city, config } = await configuredSurat();
    expect(applyBasisPoints(paise(2000), config.commissionBasisPoints)).toBe(100);
    const { config: next } = await publish(city.id, { commissionPercent: 7.5 });
    expect(applyBasisPoints(paise(2000), next.commissionBasisPoints)).toBe(150);
  });

  it('records the change in the audit trail with only the fields that changed, plus the reason', async () => {
    const { city } = await configuredSurat();
    await publish(
      city.id,
      { commissionPercent: 6, vehicles: { BIKE: { enabled: true } } },
      'Bike approval received',
    );
    const entry = await AuditLogModel.findOne({ action: 'city_config.published' }).lean();
    expect(entry).toMatchObject({
      actorType: 'admin',
      oldValue: { version: 1, commissionPercent: 5, 'vehicles.BIKE.enabled': false },
      newValue: {
        version: 2,
        reason: 'Bike approval received',
        commissionPercent: 6,
        'vehicles.BIKE.enabled': true,
      },
    });
    expect(Object.keys(entry?.newValue as object).sort()).toEqual([
      'commissionPercent',
      'reason',
      'vehicles.BIKE.enabled',
      'version',
    ]);
  });

  it('does nothing when the requested values are already in force', async () => {
    const { city } = await configuredSurat();
    const before = await AuditLogModel.countDocuments();
    const { changed, config } = await publish(city.id, {
      commissionPercent: 5,
      minFarePaise: 2000,
    });
    expect(changed).toBe(false);
    expect(config.version).toBe(1);
    expect(await CityConfigModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments()).toBe(before);
  });

  it('enables a vehicle, sets and clears a fare band, and keeps the other vehicle untouched', async () => {
    const { city } = await configuredSurat();
    const withBand = (
      await publish(city.id, {
        vehicles: { CAR: { minPricePerKmPaise: 600, maxPricePerKmPaise: 1200 } },
      })
    ).config;
    expect(withBand.vehicles.CAR).toEqual({
      enabled: true,
      minPricePerKmPaise: 600,
      maxPricePerKmPaise: 1200,
    });
    expect(withBand.vehicles['BIKE']?.enabled).toBe(false);

    const bikeOn = (await publish(city.id, { vehicles: { BIKE: { enabled: true } } })).config;
    expect(bikeOn.vehicles['BIKE']?.enabled).toBe(true);
    expect(bikeOn.vehicles['CAR']?.maxPricePerKmPaise).toBe(1200);

    const cleared = (
      await publish(city.id, {
        vehicles: { CAR: { minPricePerKmPaise: null, maxPricePerKmPaise: null } },
      })
    ).config;
    expect(cleared.vehicles.CAR).toEqual({
      enabled: true,
      minPricePerKmPaise: null,
      maxPricePerKmPaise: null,
    });
    expect(cleared.version).toBe(4);
  });

  it('sets and unsets the detour limit; unset means no detour is allowed', async () => {
    const { city } = await configuredSurat();
    const set = (await publish(city.id, { maxDetourMeters: 5000 })).config;
    expect(set).toMatchObject({ maxDetourMeters: 5000, effectiveMaxDetourMeters: 5000 });
    const unset = (await publish(city.id, { maxDetourMeters: null })).config;
    expect(unset).toMatchObject({ maxDetourMeters: null, effectiveMaxDetourMeters: 0 });
  });

  it('changes the time zone to another valid zone', async () => {
    const { city } = await configuredSurat();
    expect((await publish(city.id, { timezone: 'Asia/Dubai' })).config.timezone).toBe('Asia/Dubai');
  });

  it.each([
    ['commission above the ceiling', { commissionPercent: 51 }, 'commissionPercent'],
    ['commission with three decimals', { commissionPercent: 5.123 }, 'commissionPercent'],
    ['negative minimum fare', { minFarePaise: -1 }, 'minFarePaise'],
    ['fractional minimum fare', { minFarePaise: 20.5 }, 'minFarePaise'],
    ['detour above the ceiling', { maxDetourMeters: 60_000 }, 'maxDetourMeters'],
    ['an abbreviation as time zone', { timezone: 'IST' }, 'timezone'],
    [
      'a fare band with min above max',
      { vehicles: { CAR: { minPricePerKmPaise: 1300, maxPricePerKmPaise: 1200 } } },
      'vehicles.CAR.minPricePerKmPaise',
    ],
    [
      'half of a fare band',
      { vehicles: { CAR: { minPricePerKmPaise: 600 } } },
      'vehicles.CAR.minPricePerKmPaise',
    ],
  ])('rejects %s and changes nothing', async (_label, patch, path) => {
    const { city } = await configuredSurat();
    await expect(publish(city.id, patch)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      errors: [{ path }],
    });
    expect(await CityConfigModel.countDocuments({ cityId: city.id })).toBe(1);
    expect((await configs.getActiveCityConfig(city.id)).version).toBe(1);
  });

  it.each([
    ['an empty patch', {}, 'Reason here'],
    ['an unknown field', { comission: 6 }, 'Reason here'],
    ['a missing reason', { commissionPercent: 6 }, ''],
    ['a too-short reason', { commissionPercent: 6 }, 'ab'],
  ])('rejects %s', async (_label, patch, reason) => {
    const { city } = await configuredSurat();
    await expect(publish(city.id, patch, reason)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(await CityConfigModel.countDocuments({ cityId: city.id })).toBe(1);
  });

  it('refuses a change based on an outdated version (stale edit protection)', async () => {
    const { city } = await configuredSurat();
    await publish(city.id, { commissionPercent: 6 });
    await expect(
      publish(city.id, { minFarePaise: 2500 }, 'Based on old data', { expectedVersion: 1 }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(
      (
        await publish(city.id, { minFarePaise: 2500 }, 'Based on current data', {
          expectedVersion: 2,
        })
      ).config.version,
    ).toBe(3);
  });

  it('never edits an existing version: every stored field except status and effectiveTo is locked', async () => {
    const { config } = await configuredSurat();
    for (const update of [
      { commissionBasisPoints: 1 },
      { minFarePaise: 1 },
      { 'vehicles.BIKE.enabled': true },
      { timezone: 'UTC' },
      { version: 9 },
      { reason: 'rewritten history' },
    ]) {
      await expect(CityConfigModel.updateOne({ _id: config.id }, { $set: update })).rejects.toThrow(
        /locked/,
      );
    }
    await expect(CityConfigModel.replaceOne({ _id: config.id }, { reason: 'x' })).rejects.toThrow(
      /locked/,
    );
    expect(await configs.getCityConfigVersion(config.cityId, 1)).toMatchObject({
      commissionPercent: 5,
      minFarePaise: 2000,
    });
  });

  it('rolls back the new version when the audit entry cannot be written', async () => {
    const { city } = await configuredSurat();
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(publish(city.id, { commissionPercent: 9 })).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
    expect(await activeCount(city.id)).toBe(1);
    expect(await configs.getActiveCityConfig(city.id)).toMatchObject({
      version: 1,
      commissionPercent: 5,
    });
  });

  it('keeps exactly one live version, and no lost change, when admins publish at the same moment', async () => {
    const { city } = await configuredSurat();
    const attempts = [
      publish(city.id, { commissionPercent: 6 }),
      publish(city.id, { minFarePaise: 2500 }),
      publish(city.id, { maxDetourMeters: 3000 }),
      publish(city.id, { vehicles: { BIKE: { enabled: true } } }),
    ];
    const results = await Promise.allSettled(attempts);

    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'CONFLICT' });
    }
    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    expect(succeeded).toBeGreaterThanOrEqual(1);
    expect(await activeCount(city.id)).toBe(1);

    // Versions are contiguous: one per successful change, plus the first.
    const versions = (
      await CityConfigModel.find({ cityId: city.id }).sort({ version: 1 }).lean()
    ).map((v) => v.version);
    expect(versions).toEqual(Array.from({ length: succeeded + 1 }, (_v, i) => i + 1));

    // Every change that reported success is present in the final live configuration.
    const final = await configs.getActiveCityConfig(city.id);
    const applied = [
      final.commissionPercent === 6,
      final.minFarePaise === 2500,
      final.maxDetourMeters === 3000,
      final.vehicles['BIKE']?.enabled === true,
    ].filter(Boolean).length;
    expect(applied).toBe(succeeded);
  });

  it('lists the history, newest first, with pagination', async () => {
    const { city } = await configuredSurat();
    for (const commissionPercent of [6, 7, 8]) await publish(city.id, { commissionPercent });
    const all = await configs.listCityConfigVersions({ cityId: city.id });
    expect(all.items.map((v) => [v.version, v.status, v.commissionPercent])).toEqual([
      [4, 'active', 8],
      [3, 'retired', 7],
      [2, 'retired', 6],
      [1, 'retired', 5],
    ]);
    expect(all.pagination).toMatchObject({ total: 4, totalPages: 1 });
    expect(
      (await configs.listCityConfigVersions({ cityId: city.id, limit: '2', page: '2' })).items.map(
        (v) => v.version,
      ),
    ).toEqual([2, 1]);
    await expect(configs.listCityConfigVersions({ cityId: 'nope' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });

  it('refuses to change a configuration without an audit actor', async () => {
    const { city } = await configuredSurat();
    await expect(
      configs.publishCityConfig(city.id, { patch: { commissionPercent: 6 }, reason: 'No actor' }),
    ).rejects.toThrow(/No audit actor/);
    expect((await configs.getActiveCityConfig(city.id)).version).toBe(1);
  });
});

describe('seedCityConfigs', () => {
  it('configures active cities from the defaults and nothing else', async () => {
    await seedCatalog();
    await asAdmin(
      () =>
        catalog.createCity({
          countryCode: 'IN',
          stateCode: 'GJ',
          cityCode: 'AMD',
          name: 'Ahmedabad',
        }), // inactive
    );
    const result = await seedCityConfigs();
    expect(result).toEqual({ created: ['IN-GJ-SUR'], existing: [] });
    expect(await CityConfigModel.countDocuments()).toBe(1);
    const surat = await catalog.getCityByCode('IN', 'GJ', 'SUR');
    expect(await configs.getActiveCityConfig(surat.id)).toMatchObject({
      commissionPercent: 5,
      minFarePaise: 2000,
      reason: 'Initial configuration from defaults',
    });
  });

  it('never overwrites a configuration an admin has changed, and is safe to run concurrently', async () => {
    await seedCityConfigs().catch(() => undefined); // nothing to configure yet
    const { city } = await configuredSurat();
    await publish(city.id, { commissionPercent: 9 });

    expect(await seedCityConfigs()).toEqual({ created: [], existing: ['IN-GJ-SUR'] });
    expect((await configs.getActiveCityConfig(city.id)).commissionPercent).toBe(9);

    await CityConfigModel.deleteMany({});
    await Promise.all([seedCityConfigs(), seedCityConfigs(), seedCityConfigs()]);
    expect(await CityConfigModel.countDocuments({ cityId: city.id })).toBe(1);
  });
});

describe('the city-config command', () => {
  const cliDb = `${testDb.name}_cfg`;
  const run = (script: string, args: string[] = []) => {
    assertSafeTestDatabase(cliDb);
    return spawnSync(process.execPath, ['--use-system-ca', '--import', 'tsx', script, ...args], {
      env: { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb },
      encoding: 'utf8',
      timeout: 120_000,
    });
  };
  const cli = (...args: string[]) => run('tools/city-config.ts', args);

  afterAll(async () => {
    assertSafeTestDatabase(cliDb);
    await mongoose.connection.getClient().db(cliDb).dropDatabase();
  });

  it('shows and changes the values stored in the database', () => {
    expect(run('tools/db-indexes.ts', ['apply']).status).toBe(0);
    expect(run('tools/seed-catalog.ts').status).toBe(0);
    const seeded = run('tools/seed-city-configs.ts');
    expect(seeded.status).toBe(0);
    expect(seeded.stdout).toContain('Created:  IN-GJ-SUR');

    const first = cli('show', '--city', 'IN-GJ-SUR');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Commission:   5% (500 basis points)');
    expect(first.stdout).toContain('Minimum fare: ₹20.00 per seat (2000 paise)');
    expect(first.stdout).toContain('Max detour:   not set');

    const changed = cli(
      'set',
      '--city',
      'IN-GJ-SUR',
      '--commission',
      '6.5',
      '--min-fare',
      '25.50',
      '--max-detour-km',
      '4.5',
      '--bike',
      'on',
      '--reason',
      'Pilot pricing',
    );
    expect(changed.status).toBe(0);
    expect(changed.stdout).toContain('Published version 2.');

    const second = cli('show', '--city', 'IN-GJ-SUR');
    expect(second.stdout).toContain('Commission:   6.5% (650 basis points)');
    expect(second.stdout).toContain('Minimum fare: ₹25.50 per seat (2550 paise)');
    expect(second.stdout).toContain('Max detour:   4500 m');
    expect(second.stdout).toContain('Bike:         enabled');
    expect(second.stdout).toContain('Version:      2 (active)');

    const same = cli('set', '--city', 'IN-GJ-SUR', '--commission', '6.5', '--reason', 'No-op');
    expect(same.status).toBe(0);
    expect(same.stdout).toContain('No change');
  });

  it('refuses invalid input with a clear message and a non-zero exit code', () => {
    const tooHigh = cli(
      'set',
      '--city',
      'IN-GJ-SUR',
      '--commission',
      '99',
      '--reason',
      'Typo check',
    );
    expect(tooHigh.status).toBe(1);
    expect(tooHigh.stderr).toContain('commissionPercent');

    const noReason = cli('set', '--city', 'IN-GJ-SUR', '--commission', '6');
    expect(noReason.status).toBe(2);
    expect(noReason.stderr).toContain('--reason');

    expect(cli('set', '--city', 'IN-GJ-SUR', '--reason', 'Nothing to change').status).toBe(2);
    expect(
      cli('set', '--city', 'BADCITY', '--commission', '6', '--reason', 'Bad city').status,
    ).toBe(2);
    expect(
      cli('set', '--city', 'IN-GJ-XXX', '--commission', '6', '--reason', 'Unknown city').status,
    ).toBe(1);
    expect(
      cli('set', '--city', 'IN-GJ-SUR', '--min-fare', '20.505', '--reason', 'Bad rupees').status,
    ).toBe(1);
    expect(
      cli(
        'set',
        '--city',
        'IN-GJ-SUR',
        '--commission',
        '6',
        '--reason',
        'Stale',
        '--expected-version',
        '1',
      ).status,
    ).toBe(1);
    expect(cli('explode').status).toBe(2);
  });
});
