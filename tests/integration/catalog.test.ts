import { spawnSync } from 'node:child_process';
import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { applyIndexMigrations } from '../../src/database/indexes/manager.js';
import { runWithActor, type Actor } from '../../src/modules/audit/actor.js';
import { AuditLogModel } from '../../src/modules/audit/audit.model.js';
import { seedCatalog } from '../../src/modules/catalog/catalog.seed.js';
import * as catalog from '../../src/modules/catalog/catalog.service.js';
import { CityModel, CountryModel, StateModel } from '../../src/modules/catalog/catalog.model.js';
import { assertSafeTestDatabase, useTestDatabase } from '../support/database.js';

jest.setTimeout(120_000);

const testDb = useTestDatabase();
beforeAll(async () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error('not connected');
  await applyIndexMigrations(db);
});

const ADMIN: Actor = { type: 'admin', id: '507f1f77bcf86cd799439011', ip: '203.0.113.9' };
/** Runs catalog calls as an admin, so each write is audited. */
const asAdmin = <T>(work: () => Promise<T>): Promise<T> => runWithActor(ADMIN, work);

async function auditActions(): Promise<string[]> {
  return (await AuditLogModel.find().sort({ createdAt: 1, _id: 1 }).lean()).map(
    (entry) => entry.action,
  );
}

/** India, Gujarat and an inactive Surat, all created through the service. */
async function setup(options: { country?: boolean; state?: boolean; city?: boolean } = {}) {
  const { country = true, state = true, city = true } = options;
  return asAdmin(async () => {
    if (country)
      await catalog.createCountry({ countryCode: 'IN', name: 'India', status: 'active' });
    if (state)
      await catalog.createState({
        countryCode: 'IN',
        stateCode: 'GJ',
        name: 'Gujarat',
        status: 'active',
      });
    return city
      ? catalog.createCity({ countryCode: 'IN', stateCode: 'GJ', cityCode: 'SUR', name: 'Surat' })
      : undefined;
  });
}

describe('countries', () => {
  it('creates a country with a normalised code, defaults and an audit entry', async () => {
    const country = await asAdmin(() =>
      catalog.createCountry({ countryCode: 'in', name: ' India ' }),
    );
    expect(country).toMatchObject({ countryCode: 'IN', name: 'India', status: 'inactive' });
    expect(country.id).toMatch(/^[0-9a-f]{24}$/);
    expect(country.createdAt).toBeInstanceOf(Date);
    expect(country).not.toHaveProperty('_id');
    expect(country).not.toHaveProperty('__v');

    const audit = await AuditLogModel.findOne({ action: 'catalog.country_created' }).lean();
    expect(audit).toMatchObject({
      actorType: 'admin',
      actorId: ADMIN.id,
      ip: ADMIN.ip,
      entity: 'country',
      entityId: 'IN',
    });
  });

  it('rejects a duplicate code, whatever its case, and writes no extra audit entry', async () => {
    await asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' }));
    for (const code of ['IN', 'in', ' In ']) {
      await expect(
        asAdmin(() => catalog.createCountry({ countryCode: code, name: 'Again' })),
      ).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    }
    expect(await CountryModel.countDocuments()).toBe(1);
    expect(await auditActions()).toEqual(['catalog.country_created']);
  });

  it('reads, renames and lists countries', async () => {
    await asAdmin(async () => {
      await catalog.createCountry({ countryCode: 'IN', name: 'India', status: 'active' });
      await catalog.createCountry({ countryCode: 'AE', name: 'United Arab Emirates' });
    });
    expect((await catalog.getCountry('in')).name).toBe('India');
    await expect(catalog.getCountry('ZZ')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const renamed = await asAdmin(() => catalog.renameCountry('IN', { name: 'Bharat' }));
    expect(renamed.name).toBe('Bharat');
    const audit = await AuditLogModel.findOne({ action: 'catalog.country_updated' }).lean();
    expect(audit).toMatchObject({ oldValue: { name: 'India' }, newValue: { name: 'Bharat' } });

    const all = await catalog.listCountries({});
    expect(all.items.map((c) => c.name)).toEqual(['Bharat', 'United Arab Emirates']);
    expect(all.pagination).toMatchObject({
      page: 1,
      limit: 20,
      total: 2,
      totalPages: 1,
      hasNext: false,
    });
    expect(
      (await catalog.listCountries({ status: 'active' })).items.map((c) => c.countryCode),
    ).toEqual(['IN']);
  });

  it('cannot change the code (not editable, and strict)', async () => {
    await asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' }));
    await expect(
      asAdmin(() => catalog.renameCountry('IN', { name: 'India', countryCode: 'XX' })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await CountryModel.countDocuments({ countryCode: 'XX' })).toBe(0);
  });

  it('keeps codes locked even against direct model updates', async () => {
    await asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' }));
    await expect(
      CountryModel.updateOne({ countryCode: 'IN' }, { $set: { countryCode: 'XX' } }),
    ).rejects.toThrow(/locked/);
    await expect(
      CountryModel.updateOne({ countryCode: 'IN' }, { $set: { name: 'Bharat' } }),
    ).resolves.toBeDefined();
    expect(await CountryModel.countDocuments({ countryCode: 'IN' })).toBe(1);
  });

  it.each(['I', 'IND', '1N', ''])('rejects the invalid code "%s"', async (countryCode) => {
    await expect(
      asAdmin(() => catalog.createCountry({ countryCode, name: 'X' })),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});

describe('states', () => {
  it('creates a state under an existing country and allows the same code in another country', async () => {
    await asAdmin(async () => {
      await catalog.createCountry({ countryCode: 'IN', name: 'India' });
      await catalog.createCountry({ countryCode: 'US', name: 'United States' });
    });
    const gujarat = await asAdmin(() =>
      catalog.createState({ countryCode: 'in', stateCode: 'gj', name: 'Gujarat' }),
    );
    expect(gujarat).toMatchObject({ countryCode: 'IN', stateCode: 'GJ', status: 'inactive' });
    await expect(
      asAdmin(() => catalog.createState({ countryCode: 'US', stateCode: 'GJ', name: 'Elsewhere' })),
    ).resolves.toMatchObject({ countryCode: 'US', stateCode: 'GJ' });
  });

  it('rejects a duplicate within a country', async () => {
    await setup({ city: false });
    await expect(
      asAdmin(() =>
        catalog.createState({ countryCode: 'IN', stateCode: 'gj', name: 'Gujarat again' }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await StateModel.countDocuments()).toBe(1);
  });

  it('rejects an unknown country with a field-level error', async () => {
    await expect(
      asAdmin(() => catalog.createState({ countryCode: 'ZZ', stateCode: 'GJ', name: 'Gujarat' })),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', errors: [{ path: 'countryCode' }] });
    expect(await StateModel.countDocuments()).toBe(0);
  });

  it('reads, renames and lists with filters', async () => {
    await setup({ city: false });
    await asAdmin(() =>
      catalog.createState({ countryCode: 'IN', stateCode: 'MH', name: 'Maharashtra' }),
    );
    expect((await catalog.getState('in', 'gj')).name).toBe('Gujarat');
    await expect(catalog.getState('IN', 'KA')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await asAdmin(() => catalog.renameState('IN', 'MH', { name: 'Maharashtra State' }));
    const list = await catalog.listStates({ countryCode: 'IN' });
    expect(list.items.map((s) => s.stateCode)).toEqual(['GJ', 'MH']);
    expect(
      (await catalog.listStates({ status: 'inactive' })).items.map((s) => s.stateCode),
    ).toEqual(['MH']);
  });
});

describe('cities', () => {
  it('creates a city with local names and languages', async () => {
    await setup({ city: false });
    const city = await asAdmin(() =>
      catalog.createCity({
        countryCode: 'IN',
        stateCode: 'GJ',
        cityCode: 'sur',
        name: 'Surat',
        localNames: { gu: 'સુરત' },
        supportedLanguages: ['en', 'gu'],
      }),
    );
    expect(city).toMatchObject({
      cityCode: 'SUR',
      localNames: { gu: 'સુરત' },
      supportedLanguages: ['en', 'gu'],
      status: 'inactive',
    });
    expect(await catalog.getCityById(city.id)).toMatchObject({ id: city.id, cityCode: 'SUR' });
    expect(await catalog.getCityByCode('in', 'gj', 'sur')).toMatchObject({ id: city.id });
  });

  it('rejects a duplicate code within a state but allows it in another state', async () => {
    await setup();
    await asAdmin(() =>
      catalog.createState({ countryCode: 'IN', stateCode: 'MH', name: 'Maharashtra' }),
    );
    await expect(
      asAdmin(() =>
        catalog.createCity({
          countryCode: 'IN',
          stateCode: 'GJ',
          cityCode: 'SUR',
          name: 'Surat 2',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      asAdmin(() =>
        catalog.createCity({
          countryCode: 'IN',
          stateCode: 'MH',
          cityCode: 'SUR',
          name: 'Surat MH',
        }),
      ),
    ).resolves.toMatchObject({ stateCode: 'MH', cityCode: 'SUR' });
    expect(await CityModel.countDocuments()).toBe(2);
  });

  it('rejects a city under an unknown state', async () => {
    await expect(
      asAdmin(() =>
        catalog.createCity({ countryCode: 'IN', stateCode: 'GJ', cityCode: 'SUR', name: 'Surat' }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', errors: [{ path: 'stateCode' }] });
  });

  it('updates editable fields and audits the old and new values', async () => {
    const city = await setup();
    const updated = await asAdmin(() =>
      catalog.updateCity(city?.id ?? '', {
        name: 'Surat City',
        localNames: { gu: 'સુરત', hi: 'सूरत' },
        supportedLanguages: ['en', 'hi', 'gu'],
      }),
    );
    expect(updated).toMatchObject({
      name: 'Surat City',
      supportedLanguages: ['en', 'hi', 'gu'],
      cityCode: 'SUR',
    });
    expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(updated.createdAt.getTime());

    const audit = await AuditLogModel.findOne({ action: 'catalog.city_updated' }).lean();
    expect(audit).toMatchObject({
      entityId: city?.id,
      oldValue: { name: 'Surat', supportedLanguages: ['en'] },
      newValue: { name: 'Surat City', supportedLanguages: ['en', 'hi', 'gu'] },
    });
  });

  it('refuses to change codes or status through an update, and rejects an empty update', async () => {
    const city = await setup();
    const id = city?.id ?? '';
    for (const patch of [{ cityCode: 'XXX' }, { status: 'active' }, { countryCode: 'US' }, {}]) {
      await expect(asAdmin(() => catalog.updateCity(id, patch as never))).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    }
    expect(await catalog.getCityById(id)).toMatchObject({ cityCode: 'SUR', status: 'inactive' });
  });

  it('answers NOT_FOUND for unknown and malformed ids', async () => {
    for (const id of ['507f1f77bcf86cd799439099', 'nope', '']) {
      await expect(catalog.getCityById(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(asAdmin(() => catalog.setCityStatus(id, 'active'))).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
  });

  it('lists with filters, a stable order and pagination', async () => {
    await setup({ city: false });
    await asAdmin(async () => {
      for (const [cityCode, name] of [
        ['SUR', 'Surat'],
        ['AMD', 'Ahmedabad'],
        ['VAD', 'Vadodara'],
      ] as const) {
        await catalog.createCity({ countryCode: 'IN', stateCode: 'GJ', cityCode, name });
      }
    });
    const first = await catalog.listCities({ limit: '2' });
    expect(first.items.map((c) => c.name)).toEqual(['Ahmedabad', 'Surat']);
    expect(first.pagination).toMatchObject({ total: 3, totalPages: 2, hasNext: true });
    const second = await catalog.listCities({ limit: '2', page: '2' });
    expect(second.items.map((c) => c.name)).toEqual(['Vadodara']);
    expect(second.pagination.hasNext).toBe(false);
    expect((await catalog.listCities({ status: 'active' })).items).toEqual([]);
    expect(
      (await catalog.listCities({ stateCode: 'gj', countryCode: 'in' })).pagination.total,
    ).toBe(3);
    await expect(catalog.listCities({ limit: '101' })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
  });
});

describe('activation rules', () => {
  it('activates top-down and deactivates bottom-up', async () => {
    await asAdmin(async () => {
      await catalog.createCountry({ countryCode: 'IN', name: 'India' });
      await catalog.createState({ countryCode: 'IN', stateCode: 'GJ', name: 'Gujarat' });
    });
    const city = await asAdmin(() =>
      catalog.createCity({ countryCode: 'IN', stateCode: 'GJ', cityCode: 'SUR', name: 'Surat' }),
    );

    await asAdmin(async () => {
      await expect(catalog.setCityStatus(city.id, 'active')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await expect(catalog.setStateStatus('IN', 'GJ', 'active')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await catalog.setCountryStatus('IN', 'active');
      await expect(catalog.setCityStatus(city.id, 'active')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await catalog.setStateStatus('IN', 'GJ', 'active');
      expect((await catalog.setCityStatus(city.id, 'active')).status).toBe('active');

      await expect(catalog.setStateStatus('IN', 'GJ', 'inactive')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await expect(catalog.setCountryStatus('IN', 'inactive')).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      await catalog.setCityStatus(city.id, 'inactive');
      await catalog.setStateStatus('IN', 'GJ', 'inactive');
      await catalog.setCountryStatus('IN', 'inactive');
    });
    expect((await catalog.getCountry('IN')).status).toBe('inactive');
  });

  it('cannot create something active under an inactive parent', async () => {
    await asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' })); // inactive
    await expect(
      asAdmin(() =>
        catalog.createState({
          countryCode: 'IN',
          stateCode: 'GJ',
          name: 'Gujarat',
          status: 'active',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await StateModel.countDocuments()).toBe(0);

    await asAdmin(async () => {
      await catalog.setCountryStatus('IN', 'active');
      await catalog.createState({ countryCode: 'IN', stateCode: 'GJ', name: 'Gujarat' }); // inactive
    });
    await expect(
      asAdmin(() =>
        catalog.createCity({
          countryCode: 'IN',
          stateCode: 'GJ',
          cityCode: 'SUR',
          name: 'Surat',
          status: 'active',
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await CityModel.countDocuments()).toBe(0);
  });

  it('setting the same status again changes nothing and writes no audit entry', async () => {
    const city = await setup();
    await asAdmin(() => catalog.setCityStatus(city?.id ?? '', 'active'));
    const before = await auditActions();
    const again = await asAdmin(() => catalog.setCityStatus(city?.id ?? '', 'active'));
    expect(again.status).toBe('active');
    expect(await auditActions()).toEqual(before);
    await asAdmin(() => catalog.setCountryStatus('IN', 'active'));
    expect(await auditActions()).toEqual(before);
  });

  it('records old and new status for every change', async () => {
    const city = await setup();
    await asAdmin(() => catalog.setCityStatus(city?.id ?? '', 'active'));
    await asAdmin(() => catalog.setCityStatus(city?.id ?? '', 'inactive'));
    const entries = await AuditLogModel.find({ action: 'catalog.city_status_changed' })
      .sort({ createdAt: 1 })
      .lean();
    expect(entries.map((e) => [e.oldValue, e.newValue])).toEqual([
      [{ status: 'inactive' }, { status: 'active' }],
      [{ status: 'active' }, { status: 'inactive' }],
    ]);
  });

  it('never leaves a city active under a state that is being deactivated at the same moment', async () => {
    for (let round = 0; round < 6; round += 1) {
      await CityModel.deleteMany({}); // collections are emptied directly: the catalog itself never deletes
      await StateModel.deleteMany({});
      await CountryModel.deleteMany({});
      const city = await setup();

      const results = await Promise.allSettled([
        asAdmin(() => catalog.setStateStatus('IN', 'GJ', 'inactive')),
        asAdmin(() => catalog.setCityStatus(city?.id ?? '', 'active')),
      ]);

      const state = await StateModel.findOne({ stateCode: 'GJ' }).lean();
      const stored = await CityModel.findOne({ cityCode: 'SUR' }).lean();
      // The forbidden combination: inactive state with an active city.
      expect(state?.status === 'inactive' && stored?.status === 'active').toBe(false);
      // Exactly one of the two requests wins, the other is refused cleanly.
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((r) => r.status === 'rejected');
      expect((loser as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });
    }
  });
});

describe('audit and atomicity', () => {
  it('rolls back the change when the audit entry cannot be written', async () => {
    const spy = jest.spyOn(AuditLogModel, 'create').mockRejectedValueOnce(new Error('audit down'));
    try {
      await expect(
        asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' })),
      ).rejects.toThrow('audit down');
    } finally {
      spy.mockRestore();
    }
    expect(await CountryModel.countDocuments()).toBe(0);
  });

  it('refuses to write without an audit actor, and writes nothing', async () => {
    await expect(catalog.createCountry({ countryCode: 'IN', name: 'India' })).rejects.toThrow(
      /No audit actor/,
    );
    expect(await CountryModel.countDocuments()).toBe(0);
    expect(await AuditLogModel.countDocuments()).toBe(0);
  });

  it('two simultaneous creations of the same country produce one record and one clean conflict', async () => {
    const results = await Promise.allSettled([
      asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' })),
      asAdmin(() => catalog.createCountry({ countryCode: 'IN', name: 'India' })),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toMatchObject({
      code: 'CONFLICT',
    });
    expect(await CountryModel.countDocuments()).toBe(1);
    expect(await AuditLogModel.countDocuments({ action: 'catalog.country_created' })).toBe(1);
  });

  it('has no delete or remove operation: catalog entries are deactivated, never deleted', () => {
    const operations = Object.keys(catalog);
    expect(operations.filter((name) => /delete|remove|destroy|drop/i.test(name))).toEqual([]);
    expect(operations).toEqual(
      expect.arrayContaining(['setCityStatus', 'setStateStatus', 'setCountryStatus']),
    );
  });
});

describe('seedCatalog', () => {
  it('creates India, Gujarat and Surat as active, with Surat in three languages', async () => {
    const result = await seedCatalog();
    expect(result).toEqual({
      created: ['country IN', 'state IN-GJ', 'city IN-GJ-SUR'],
      existing: [],
    });

    expect(await catalog.getCountry('IN')).toMatchObject({ name: 'India', status: 'active' });
    expect(await catalog.getState('IN', 'GJ')).toMatchObject({ name: 'Gujarat', status: 'active' });
    expect(await catalog.getCityByCode('IN', 'GJ', 'SUR')).toMatchObject({
      name: 'Surat',
      status: 'active',
      supportedLanguages: ['en', 'hi', 'gu'],
      localNames: { en: 'Surat', hi: 'सूरत', gu: 'સુરત' },
    });
    const audit = await AuditLogModel.find().lean();
    expect(audit).toHaveLength(3);
    expect(audit.every((entry) => entry.actorType === 'system' && entry.actorId === 'seed')).toBe(
      true,
    );
  });

  it('is idempotent and never overwrites what an admin changed', async () => {
    await seedCatalog();
    await asAdmin(async () => {
      const surat = await catalog.getCityByCode('IN', 'GJ', 'SUR');
      await catalog.updateCity(surat.id, { name: 'Surat (edited)' });
      await catalog.setCityStatus(surat.id, 'inactive');
    });
    const again = await seedCatalog();
    expect(again).toEqual({
      created: [],
      existing: ['country IN', 'state IN-GJ', 'city IN-GJ-SUR'],
    });
    expect(await catalog.getCityByCode('IN', 'GJ', 'SUR')).toMatchObject({
      name: 'Surat (edited)',
      status: 'inactive',
    });
    expect(await CityModel.countDocuments()).toBe(1);
  });

  it('copes with several seeds at once', async () => {
    await Promise.all([seedCatalog(), seedCatalog(), seedCatalog()]);
    expect(await CountryModel.countDocuments()).toBe(1);
    expect(await StateModel.countDocuments()).toBe(1);
    expect(await CityModel.countDocuments()).toBe(1);
  });
});

describe('the seed:catalog command', () => {
  const cliDb = `${testDb.name}_catalog`;
  const run = (script: string, args: string[] = []) => {
    assertSafeTestDatabase(cliDb);
    return spawnSync(process.execPath, ['--use-system-ca', '--import', 'tsx', script, ...args], {
      env: { ...process.env, NODE_ENV: 'test', MONGODB_DB_NAME: cliDb },
      encoding: 'utf8',
      timeout: 90_000,
    });
  };

  afterAll(async () => {
    assertSafeTestDatabase(cliDb);
    await mongoose.connection.getClient().db(cliDb).dropDatabase();
  });

  it('refuses to run before the indexes exist', () => {
    const result = run('tools/seed-catalog.ts');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('db:indexes');
  });

  it('seeds once, then leaves everything as it is', () => {
    expect(run('tools/db-indexes.ts', ['apply']).status).toBe(0);
    const first = run('tools/seed-catalog.ts');
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Created:  country IN, state IN-GJ, city IN-GJ-SUR');
    const second = run('tools/seed-catalog.ts');
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('Created:  nothing');
  });
});
