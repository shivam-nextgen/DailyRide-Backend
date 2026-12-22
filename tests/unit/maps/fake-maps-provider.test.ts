import { jest } from '@jest/globals';
import { parseEnv } from '../../../src/config/env.js';
import {
  FakeMapsProvider,
  createMapsProvider,
  getMapsProvider,
  resetMapsProvider,
} from '../../../src/services/maps/index.js';

describe('FakeMapsProvider', () => {
  const provider = new FakeMapsProvider();

  it('finds Surat sample places and respects limit', async () => {
    const all = await provider.autocomplete({ query: 'Surat' });
    expect(all.length).toBeGreaterThanOrEqual(2);
    const limited = await provider.autocomplete({ query: 'Surat', limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('returns place details and throws NOT_FOUND for unknown placeId', async () => {
    const details = await provider.getPlaceDetails({ placeId: 'fake-surat-station' });
    expect(details.location).toEqual([72.8407, 21.2049]);
    await expect(provider.getPlaceDetails({ placeId: 'does-not-exist' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('reverse geocodes to the nearest sample place while keeping the requested coordinates', async () => {
    const result = await provider.reverseGeocode({ location: [72.84, 21.205] });
    expect(result.placeId).toBe('fake-surat-station');
    expect(result.location).toEqual([72.84, 21.205]);
  });

  it('computes a deterministic route with a non-empty encoded polyline', async () => {
    const route = await provider.computeRoute({
      origin: [72.8407, 21.2049],
      waypoints: [[72.7933, 21.1959]],
      destination: [72.7418, 21.1141],
    });
    expect(route.provider).toBe('fake');
    expect(route.distanceMeters).toBeGreaterThan(5_000);
    expect(route.durationSeconds).toBeGreaterThan(300);
    expect(route.encodedPolyline.length).toBeGreaterThan(4);
  });
});

describe('createMapsProvider', () => {
  it('defaults to fake behind the resilience wrapper', async () => {
    const provider = createMapsProvider(parseEnv({}));
    expect(provider.name).toBe('fake');
    expect(await provider.autocomplete({ query: 'Vesu' })).toHaveLength(1);
  });

  it('creates the google provider when MAPS_PROVIDER=google', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ suggestions: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const provider = createMapsProvider(
      parseEnv({ MAPS_PROVIDER: 'google', GOOGLE_MAPS_SERVER_KEY: 'test-maps-key' }),
      { fetchFn },
    );
    expect(provider.name).toBe('google');
    expect(await provider.autocomplete({ query: 'Adajan' })).toEqual([]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('shares one process-wide provider and can be reset', () => {
    resetMapsProvider();
    const first = getMapsProvider(parseEnv({}));
    expect(getMapsProvider(parseEnv({}))).toBe(first);
    resetMapsProvider();
    expect(getMapsProvider(parseEnv({}))).not.toBe(first);
    resetMapsProvider();
  });
});
