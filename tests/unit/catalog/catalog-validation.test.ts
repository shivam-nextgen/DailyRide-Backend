import type { Document } from 'mongoose';
import {
  cityCodeSchema,
  countryCodeSchema,
  createCitySchema,
  createCountrySchema,
  createStateSchema,
  listCitiesQuerySchema,
  stateCodeSchema,
  updateCitySchema,
  updateNameSchema,
} from '../../../src/modules/catalog/catalog.validation.js';
import { CityModel, CountryModel, StateModel } from '../../../src/modules/catalog/catalog.model.js';

const errorPaths = (doc: Document): string[] => Object.keys(doc.validateSync()?.errors ?? {});

describe('code schemas', () => {
  it.each([
    [
      'country',
      countryCodeSchema,
      [
        ['in', 'IN'],
        [' IN ', 'IN'],
        ['us', 'US'],
      ],
      ['I', 'IND', '1N', 'I N', '', 'ÍN'],
    ],
    [
      'state',
      stateCodeSchema,
      [
        ['gj', 'GJ'],
        ['MH', 'MH'],
        ['07', '07'],
        ['a', 'A'],
      ],
      ['', 'GUJA', 'G-J', 'G J'],
    ],
    [
      'city',
      cityCodeSchema,
      [
        ['sur', 'SUR'],
        ['MUMBAI', 'MUMBAI'],
        ['b2', 'B2'],
        ['  del  ', 'DEL'],
      ],
      ['S', '1AB', 'TOOLONGX', 'SU R', ''],
    ],
  ] as const)(
    '%s codes are trimmed, uppercased and format-checked',
    (_name, schema, valid, invalid) => {
      for (const [input, expected] of valid) expect(schema.parse(input)).toBe(expected);
      for (const input of invalid) expect(schema.safeParse(input).success).toBe(false);
    },
  );

  it('rejects non-strings', () => {
    for (const bad of [null, undefined, 1, {}, ['IN']]) {
      expect(countryCodeSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('create schemas', () => {
  it('country: defaults to inactive and normalises the code', () => {
    expect(createCountrySchema.parse({ countryCode: 'in', name: ' India ' })).toEqual({
      countryCode: 'IN',
      name: 'India',
      status: 'inactive',
    });
  });

  it('state: requires country, code and name', () => {
    expect(
      createStateSchema.parse({ countryCode: 'in', stateCode: 'gj', name: 'Gujarat' }),
    ).toMatchObject({
      countryCode: 'IN',
      stateCode: 'GJ',
      status: 'inactive',
    });
    expect(createStateSchema.safeParse({ countryCode: 'IN', name: 'Gujarat' }).success).toBe(false);
  });

  it('city: defaults to English only, no local names and inactive', () => {
    expect(
      createCitySchema.parse({
        countryCode: 'in',
        stateCode: 'gj',
        cityCode: 'sur',
        name: 'Surat',
      }),
    ).toEqual({
      countryCode: 'IN',
      stateCode: 'GJ',
      cityCode: 'SUR',
      name: 'Surat',
      localNames: {},
      supportedLanguages: ['en'],
      status: 'inactive',
    });
  });

  it.each([
    ['unknown field', { isAdmin: true }],
    ['empty name', { name: '   ' }],
    ['name over 100 characters', { name: 'x'.repeat(101) }],
    ['no languages', { supportedLanguages: [] }],
    ['unsupported language', { supportedLanguages: ['fr'] }],
    ['duplicate languages', { supportedLanguages: ['en', 'en'] }],
    ['unknown local name language', { localNames: { fr: 'Surat' } }],
    ['invalid status', { status: 'archived' }],
  ])('city rejects %s', (_label, patch) => {
    const base = { countryCode: 'IN', stateCode: 'GJ', cityCode: 'SUR', name: 'Surat' };
    expect(createCitySchema.safeParse({ ...base, ...patch }).success).toBe(false);
  });

  it('accepts local names and several languages', () => {
    const parsed = createCitySchema.parse({
      countryCode: 'IN',
      stateCode: 'GJ',
      cityCode: 'SUR',
      name: 'Surat',
      localNames: { gu: 'સુરત', hi: 'सूरत' },
      supportedLanguages: ['en', 'hi', 'gu'],
    });
    expect(parsed.localNames).toEqual({ gu: 'સુરત', hi: 'सूरत' });
  });
});

describe('update schemas', () => {
  it('only allows the editable fields, never codes or status', () => {
    expect(updateCitySchema.parse({ name: 'Surat City' })).toEqual({ name: 'Surat City' });
    expect(updateCitySchema.safeParse({ cityCode: 'XXX' }).success).toBe(false);
    expect(updateCitySchema.safeParse({ status: 'active' }).success).toBe(false);
    expect(updateCitySchema.safeParse({ countryCode: 'US' }).success).toBe(false);
  });

  it('rejects an empty patch', () => {
    expect(updateCitySchema.safeParse({}).success).toBe(false);
  });

  it('rename needs a name and nothing else', () => {
    expect(updateNameSchema.parse({ name: ' Gujarat ' })).toEqual({ name: 'Gujarat' });
    expect(updateNameSchema.safeParse({ name: 'x', stateCode: 'ZZ' }).success).toBe(false);
  });
});

describe('list queries', () => {
  it('apply the shared pagination bounds and normalise filters', () => {
    expect(listCitiesQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(
      listCitiesQuerySchema.parse({
        countryCode: 'in',
        stateCode: 'gj',
        status: 'active',
        page: '2',
        limit: '50',
      }),
    ).toEqual({ countryCode: 'IN', stateCode: 'GJ', status: 'active', page: 2, limit: 50 });
  });

  it('rejects out-of-range pagination and unknown statuses', () => {
    expect(listCitiesQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(listCitiesQuerySchema.safeParse({ page: '0' }).success).toBe(false);
    expect(listCitiesQuerySchema.safeParse({ status: 'deleted' }).success).toBe(false);
  });
});

describe('models', () => {
  const city = {
    countryCode: 'IN',
    stateCode: 'GJ',
    cityCode: 'SUR',
    name: 'Surat',
    supportedLanguages: ['en'],
  };

  it('store codes uppercase, trimmed, and default to inactive', () => {
    const doc = new CityModel({ ...city, cityCode: ' sur ' });
    expect(doc.cityCode).toBe('SUR');
    expect(doc.status).toBe('inactive');
    expect(errorPaths(doc)).toEqual([]);
  });

  it('refuse malformed codes, unknown status and empty language lists', () => {
    expect(errorPaths(new CityModel({ ...city, cityCode: 'S' }))).toEqual(['cityCode']);
    expect(errorPaths(new CityModel({ ...city, status: 'archived' }))).toEqual(['status']);
    expect(errorPaths(new CityModel({ ...city, supportedLanguages: [] }))).toEqual([
      'supportedLanguages',
    ]);
    expect(errorPaths(new CityModel({ ...city, supportedLanguages: ['fr'] }))).toEqual([
      'supportedLanguages.0',
    ]);
  });

  it('country and state validate their codes too', () => {
    expect(errorPaths(new CountryModel({ countryCode: 'IND', name: 'India' }))).toEqual([
      'countryCode',
    ]);
    expect(
      errorPaths(new StateModel({ countryCode: 'IN', stateCode: 'GUJA', name: 'Gujarat' })),
    ).toEqual(['stateCode']);
  });

  it('use the camelCase plural collection names from the index definitions', () => {
    expect(CountryModel.collection.name).toBe('countries');
    expect(StateModel.collection.name).toBe('states');
    expect(CityModel.collection.name).toBe('cities');
  });
});
