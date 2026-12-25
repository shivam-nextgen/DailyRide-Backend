import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_COMMISSION_PERCENT,
  DEFAULT_MIN_FARE_PAISE,
  defaultCityConfigValues,
} from '../../../src/modules/city-config/city-config.defaults.js';
import { diffValues } from '../../../src/modules/city-config/city-config.service.js';
import {
  applyPatch,
  cityConfigPatchSchema,
  cityConfigValuesSchema,
  isTimeZone,
  MAX_COMMISSION_PERCENT,
  publishCityConfigSchema,
  type CityConfigValues,
} from '../../../src/modules/city-config/city-config.validation.js';
import { CityConfigModel } from '../../../src/modules/city-config/city-config.model.js';

const valid = (): CityConfigValues => defaultCityConfigValues('IN');
const withChange = (change: object): unknown => ({ ...valid(), ...change });
const accepts = (value: unknown): boolean => cityConfigValuesSchema.safeParse(value).success;
const vehicles = (
  CAR: object,
  BIKE: object = valid().vehicles['BIKE'] ?? {
    enabled: false,
    minPricePerKmPaise: null,
    maxPricePerKmPaise: null,
  },
) => ({ BIKE, CAR });
const car = (change: object) => ({ ...valid().vehicles['CAR'], ...change });

describe('default values for a new city', () => {
  it('start from the confirmed business values: 5% commission and a 20 rupee minimum fare', () => {
    const defaults = valid();
    expect(DEFAULT_COMMISSION_PERCENT).toBe(5);
    expect(DEFAULT_MIN_FARE_PAISE).toBe(2000);
    expect(defaults).toMatchObject({
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      commissionPercent: 5,
      minFarePaise: 2000,
    });
  });

  it('leave the open decisions unset: detour limit and fare bands', () => {
    const defaults = valid();
    expect(defaults.maxDetourMeters).toBeNull();
    expect(defaults.vehicles.CAR).toEqual({
      enabled: true,
      minPricePerKmPaise: null,
      maxPricePerKmPaise: null,
    });
    expect(defaults.vehicles.BIKE).toEqual({
      enabled: false,
      minPricePerKmPaise: null,
      maxPricePerKmPaise: null,
    });
  });

  it('are themselves valid configuration', () => {
    expect(accepts(valid())).toBe(true);
  });

  it('exist only for countries we know; others must give currency and time zone', () => {
    expect(() => defaultCityConfigValues('US')).toThrow(/No defaults exist/);
  });
});

describe('time zones', () => {
  it.each([
    'Asia/Kolkata',
    'Asia/Dubai',
    'Europe/London',
    'UTC',
    'America/Argentina/Buenos_Aires',
    'Etc/GMT+5',
  ])('accepts %s', (zone) => {
    expect(isTimeZone(zone)).toBe(true);
  });

  it.each([
    ['wrong capitalisation', 'asia/kolkata'],
    ['an abbreviation', 'IST'],
    ['a UTC offset', '+05:30'],
    ['an unknown zone', 'Mars/Base'],
    ['empty', ''],
    ['leading space', ' Asia/Kolkata'],
    ['trailing newline', 'Asia/Kolkata\n'],
    ['a region only', 'Asia'],
    ['path traversal', 'Asia/../etc'],
  ])('rejects %s', (_label, zone) => {
    expect(isTimeZone(zone)).toBe(false);
  });
});

describe('validation of a full configuration', () => {
  it.each([0, 5, 7.5, 12.75, 0.01, MAX_COMMISSION_PERCENT])(
    'accepts commission %s%%',
    (commissionPercent) => {
      expect(accepts(withChange({ commissionPercent }))).toBe(true);
    },
  );

  it.each([-1, 50.01, 100, 5.123, 0.001, Number.NaN, Infinity, '5', null])(
    'rejects commission %s',
    (commissionPercent) => {
      expect(accepts(withChange({ commissionPercent }))).toBe(false);
    },
  );

  it.each([0, 1, 2000, 2550, 100_000])('accepts a minimum fare of %s paise', (minFarePaise) => {
    expect(accepts(withChange({ minFarePaise }))).toBe(true);
  });

  it.each([-1, 20.5, 100_001, '2000', null, Number.NaN])(
    'rejects a minimum fare of %s',
    (minFarePaise) => {
      expect(accepts(withChange({ minFarePaise }))).toBe(false);
    },
  );

  it.each([null, 0, 1, 5000, 50_000])('accepts a detour limit of %s', (maxDetourMeters) => {
    expect(accepts(withChange({ maxDetourMeters }))).toBe(true);
  });

  it.each([-1, 1.5, 50_001, '5000', Number.NaN])(
    'rejects a detour limit of %s',
    (maxDetourMeters) => {
      expect(accepts(withChange({ maxDetourMeters }))).toBe(false);
    },
  );

  it('only accepts INR as the currency', () => {
    expect(accepts(withChange({ currency: 'INR' }))).toBe(true);
    for (const currency of ['USD', 'inr', '', null])
      expect(accepts(withChange({ currency }))).toBe(false);
  });

  it('requires at least one valid uppercase vehicle type code', () => {
    expect(accepts(withChange({ vehicles: {} }))).toBe(false);
    expect(
      accepts(withChange({ vehicles: { 'bad-code': valid().vehicles['CAR'] } })),
    ).toBe(false);
    expect(
      accepts(withChange({ vehicles: { ...valid().vehicles, AUTO: valid().vehicles['CAR'] } })),
    ).toBe(true);
  });

  it('accepts a complete fare band, or none, but not half of one', () => {
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 600, maxPricePerKmPaise: 1200 })),
        }),
      ),
    ).toBe(true);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 800, maxPricePerKmPaise: 800 })),
        }),
      ),
    ).toBe(true);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 600, maxPricePerKmPaise: null })),
        }),
      ),
    ).toBe(false);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: null, maxPricePerKmPaise: 1200 })),
        }),
      ),
    ).toBe(false);
  });

  it('rejects a band whose minimum exceeds its maximum, zero or fractional prices', () => {
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 1300, maxPricePerKmPaise: 1200 })),
        }),
      ),
    ).toBe(false);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 0, maxPricePerKmPaise: 1200 })),
        }),
      ),
    ).toBe(false);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 6.5, maxPricePerKmPaise: 12 })),
        }),
      ),
    ).toBe(false);
    expect(
      accepts(
        withChange({
          vehicles: vehicles(car({ minPricePerKmPaise: 600, maxPricePerKmPaise: 100_001 })),
        }),
      ),
    ).toBe(false);
  });

  it('rejects unknown fields, so a typo cannot be silently ignored', () => {
    expect(accepts(withChange({ comission: 6 }))).toBe(false);
    expect(accepts(withChange({ vehicles: vehicles(car({ enabld: true })) }))).toBe(false);
  });
});

describe('patches', () => {
  it('merges scalars and merges vehicles one type and one field at a time, without mutating the input', () => {
    const current = valid();
    const snapshot = JSON.stringify(current);
    const merged = applyPatch(
      current,
      cityConfigPatchSchema.parse({
        commissionPercent: 6,
        vehicles: {
          BIKE: { enabled: true },
          CAR: { minPricePerKmPaise: 600, maxPricePerKmPaise: 1200 },
        },
      }),
    ) as CityConfigValues;
    expect(merged.commissionPercent).toBe(6);
    expect(merged.minFarePaise).toBe(2000); // untouched
    expect(merged.vehicles.BIKE).toEqual({
      enabled: true,
      minPricePerKmPaise: null,
      maxPricePerKmPaise: null,
    });
    expect(merged.vehicles.CAR).toEqual({
      enabled: true,
      minPricePerKmPaise: 600,
      maxPricePerKmPaise: 1200,
    });
    expect(JSON.stringify(current)).toBe(snapshot);
  });

  it('can set the detour limit back to unset with null', () => {
    const merged = applyPatch(
      { ...valid(), maxDetourMeters: 5000 },
      cityConfigPatchSchema.parse({ maxDetourMeters: null }),
    ) as CityConfigValues;
    expect(merged.maxDetourMeters).toBeNull();
  });

  it.each([
    ['empty', {}],
    ['empty vehicles', { vehicles: {} }],
    ['an unknown field', { comission: 6 }],
    ['an invalid vehicle code', { vehicles: { 'bad-code': { enabled: true } } }],
    ['an unknown vehicle field', { vehicles: { CAR: { seats: 4 } } }],
  ])('rejects a patch that is %s', (_label, patch) => {
    expect(cityConfigPatchSchema.safeParse(patch).success).toBe(false);
  });

  it('a publish request needs a reason of at least three characters', () => {
    const request = { patch: { commissionPercent: 6 }, reason: 'Pilot pricing review' };
    expect(publishCityConfigSchema.safeParse(request).success).toBe(true);
    expect(publishCityConfigSchema.parse({ ...request, reason: '  trimmed reason  ' }).reason).toBe(
      'trimmed reason',
    );
    for (const reason of ['', '  ', 'ab', 'x'.repeat(501), undefined, 5]) {
      expect(publishCityConfigSchema.safeParse({ ...request, reason }).success).toBe(false);
    }
    expect(publishCityConfigSchema.safeParse({ patch: request.patch }).success).toBe(false);
    expect(publishCityConfigSchema.safeParse({ ...request, expectedVersion: 0 }).success).toBe(
      false,
    );
    expect(publishCityConfigSchema.safeParse({ ...request, expectedVersion: 2 }).success).toBe(
      true,
    );
  });
});

describe('diffValues', () => {
  it('reports nothing when nothing changed', () => {
    expect(diffValues(valid(), valid())).toEqual({ oldValue: {}, newValue: {}, changed: false });
  });

  it('reports exactly the fields that changed, by path', () => {
    const after: CityConfigValues = {
      ...valid(),
      commissionPercent: 7.5,
      vehicles: {
        ...valid().vehicles,
        BIKE: { enabled: true, minPricePerKmPaise: null, maxPricePerKmPaise: null },
      },
    };
    expect(diffValues(valid(), after)).toEqual({
      oldValue: { commissionPercent: 5, 'vehicles.BIKE.enabled': false },
      newValue: { commissionPercent: 7.5, 'vehicles.BIKE.enabled': true },
      changed: true,
    });
  });

  it('sees a detour limit being set and unset', () => {
    expect(diffValues(valid(), { ...valid(), maxDetourMeters: 5000 }).newValue).toEqual({
      maxDetourMeters: 5000,
    });
    expect(diffValues({ ...valid(), maxDetourMeters: 5000 }, valid()).newValue).toEqual({
      maxDetourMeters: null,
    });
  });
});

describe('the model', () => {
  it('is stored in the cityConfigs collection', () => {
    expect(CityConfigModel.collection.name).toBe('cityConfigs');
  });

  it('rejects fractional paise and a negative commission at the storage layer too', () => {
    const base = {
      cityId: '507f1f77bcf86cd799439011',
      countryCode: 'IN',
      stateCode: 'GJ',
      cityCode: 'SUR',
      version: 1,
      currency: 'INR',
      timezone: 'Asia/Kolkata',
      commissionBasisPoints: 500,
      minFarePaise: 2000,
      maxDetourMeters: null,
      vehicles: valid().vehicles,
      reason: 'test',
      effectiveFrom: new Date(),
    };
    expect(new CityConfigModel(base).validateSync()).toBeUndefined();
    expect(
      Object.keys(
        new CityConfigModel({ ...base, minFarePaise: 20.5 }).validateSync()?.errors ?? {},
      ),
    ).toEqual(['minFarePaise']);
    expect(
      Object.keys(
        new CityConfigModel({ ...base, commissionBasisPoints: -1 }).validateSync()?.errors ?? {},
      ),
    ).toEqual(['commissionBasisPoints']);
  });
});

describe('values come from the database, not from code', () => {
  function sourceFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((name) => {
      const path = join(directory, name);
      return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith('.ts') ? [path] : [];
    });
  }

  it('no module except the city-config service imports the defaults', () => {
    const importers = sourceFiles('src')
      .filter((file) => readFileSync(file, 'utf8').includes('city-config.defaults'))
      .map((file) => file.replaceAll('\\', '/'));
    expect(importers).toEqual(['src/modules/city-config/city-config.service.ts']);
  });
});
