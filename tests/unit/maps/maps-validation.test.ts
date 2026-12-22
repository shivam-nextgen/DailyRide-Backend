import {
  autocompleteQuerySchema,
  placeDetailsQuerySchema,
  placeIdParamsSchema,
  reverseGeocodeQuerySchema,
} from '../../../src/modules/maps/maps.validation.js';

describe('autocompleteQuerySchema', () => {
  it('cleans query text, coerces numbers and applies defaults', () => {
    expect(
      autocompleteQuerySchema.parse({
        q: '  Surat   Station  ',
        lat: '21.1702',
        lng: '72.8311',
      }),
    ).toEqual({
      q: 'Surat Station',
      lat: 21.1702,
      lng: 72.8311,
      radius_m: 25_000,
      limit: 5,
    });
  });

  it('allows search without bias coordinates', () => {
    expect(autocompleteQuerySchema.parse({ q: 'Adajan' })).toEqual({
      q: 'Adajan',
      radius_m: 25_000,
      limit: 5,
    });
  });

  it.each([
    ['single-letter query', { q: 'a' }],
    ['whitespace-only query', { q: '   ' }],
    ['control characters', { q: 'Surat\nStation' }],
    ['overlong query', { q: 'x'.repeat(201) }],
    ['lat without lng', { q: 'Surat', lat: '21.17' }],
    ['lng without lat', { q: 'Surat', lng: '72.83' }],
    ['lat out of range', { q: 'Surat', lat: '91', lng: '72.83' }],
    ['lng out of range', { q: 'Surat', lat: '21.17', lng: '181' }],
    ['invalid coordinate text', { q: 'Surat', lat: 'abc', lng: '72.83' }],
    ['empty coordinate string', { q: 'Surat', lat: '', lng: '72.83' }],
    ['limit over 10', { q: 'Surat', limit: '11' }],
    ['radius below 100', { q: 'Surat', radius_m: '50' }],
    ['short session token', { q: 'Surat', session_token: 'abc' }],
    ['unknown query field', { q: 'Surat', extra: 'nope' }],
  ])('rejects %s', (_name, input) => {
    expect(autocompleteQuerySchema.safeParse(input).success).toBe(false);
  });
});

describe('placeIdParamsSchema & placeDetailsQuerySchema', () => {
  it('trims valid placeId and optional session token', () => {
    expect(placeIdParamsSchema.parse({ placeId: '  ChIJ123  ' })).toEqual({ placeId: 'ChIJ123' });
    expect(placeDetailsQuerySchema.parse({ session_token: 'session-12345' })).toEqual({
      session_token: 'session-12345',
    });
  });

  it('rejects invalid placeId or unknown query params', () => {
    expect(placeIdParamsSchema.safeParse({ placeId: '   ' }).success).toBe(false);
    expect(placeIdParamsSchema.safeParse({ placeId: 'bad\tid' }).success).toBe(false);
    expect(placeDetailsQuerySchema.safeParse({ key: 'leak' }).success).toBe(false);
  });
});

describe('reverseGeocodeQuerySchema', () => {
  it('coerces valid lat/lng query strings', () => {
    expect(reverseGeocodeQuerySchema.parse({ lat: '21.1702', lng: '72.8311' })).toEqual({
      lat: 21.1702,
      lng: 72.8311,
    });
  });

  it.each([
    ['missing lat', { lng: '72.83' }],
    ['missing lng', { lat: '21.17' }],
    ['lat out of bounds', { lat: '-95', lng: '72.83' }],
    ['lng out of bounds', { lat: '21.17', lng: '190' }],
    ['empty strings', { lat: '', lng: '' }],
    ['unknown param', { lat: '21.17', lng: '72.83', region: 'US' }],
  ])('rejects %s', (_name, input) => {
    expect(reverseGeocodeQuerySchema.safeParse(input).success).toBe(false);
  });
});
