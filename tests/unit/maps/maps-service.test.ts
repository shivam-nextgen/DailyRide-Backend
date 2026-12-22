import { jest } from '@jest/globals';
import {
  InMemoryMapsCache,
  RedisMapsCache,
  type MapsCache,
} from '../../../src/modules/maps/maps-cache.js';
import {
  createMapsService,
  MAPS_CACHE_TTL_SECONDS,
} from '../../../src/modules/maps/maps.service.js';
import type { MapsProvider } from '../../../src/services/maps/maps-provider.js';

function stubProvider(overrides: Partial<MapsProvider> = {}): MapsProvider {
  const unused = () => Promise.reject(new Error('not stubbed'));
  return {
    name: 'stub',
    autocomplete: unused,
    getPlaceDetails: unused,
    reverseGeocode: unused,
    computeRoute: unused,
    ...overrides,
  };
}

describe('InMemoryMapsCache', () => {
  it('expires entries after TTL and stays bounded by maxEntries', async () => {
    let time = 1_000;
    const cache = new InMemoryMapsCache(2, () => time);

    await cache.set('a', { ok: 1 }, 10);
    await cache.set('b', { ok: 2 }, 10);
    await cache.set('c', { ok: 3 }, 10); // evicts 'a'

    expect(await cache.get('a')).toBeUndefined();
    expect(await cache.get('b')).toEqual({ ok: 2 });
    expect(await cache.get('c')).toEqual({ ok: 3 });

    time += 10_000;
    expect(await cache.get('b')).toBeUndefined();
  });
});

describe('RedisMapsCache', () => {
  it('fails soft on Redis read/write errors', async () => {
    const cache = new RedisMapsCache(() => {
      throw new Error('redis down');
    });
    await expect(cache.get('missing')).resolves.toBeUndefined();
    await expect(cache.set('k', { a: 1 }, 60)).resolves.toBeUndefined();
  });
});

describe('createMapsService caching and normalization', () => {
  it('caches autocomplete by lowercased query and rounded bias coordinates without leaking raw text in keys', async () => {
    const autocomplete = jest
      .fn<MapsProvider['autocomplete']>()
      .mockResolvedValue([{ placeId: 'p1', description: 'Surat', mainText: 'Surat' }]);
    const keys: string[] = [];
    const inner = new InMemoryMapsCache();
    const cache: MapsCache = {
      get: (k) => inner.get(k),
      set: (k, v, ttl) => {
        keys.push(k);
        expect(ttl).toBe(MAPS_CACHE_TTL_SECONDS.autocomplete);
        return inner.set(k, v, ttl);
      },
    };
    const service = createMapsService({ provider: stubProvider({ autocomplete }), cache });

    const first = await service.autocomplete({
      q: 'Surat Station',
      lat: 21.1711,
      lng: 72.8312,
      radius_m: 25_000,
      limit: 5,
    });
    // Slightly shifted coordinate in the same ~1.1 km rounded bucket + different case -> cache hit!
    const second = await service.autocomplete({
      q: 'surat station',
      lat: 21.1744,
      lng: 72.8349,
      radius_m: 25_000,
      limit: 5,
    });

    expect(first).toEqual(second);
    expect(autocomplete).toHaveBeenCalledTimes(1);
    expect(autocomplete).toHaveBeenCalledWith({
      query: 'Surat Station',
      bias: [72.8312, 21.1711], // GeoJSON [lng, lat]
      radiusMeters: 25_000,
      limit: 5,
    });
    expect(keys[0]).toMatch(/^ac:[0-9a-f]{32}$/);
    expect(keys[0]).not.toContain('surat');
  });

  it('caches place details for 24h', async () => {
    const getPlaceDetails = jest.fn<MapsProvider['getPlaceDetails']>().mockResolvedValue({
      placeId: 'p1',
      name: 'Vesu',
      address: 'Vesu, Surat',
      location: [72.7711, 21.1418],
    });
    const setSpy = jest.fn<MapsCache['set']>().mockResolvedValue(undefined);
    const inner = new InMemoryMapsCache();
    const cache: MapsCache = {
      get: (k) => inner.get(k),
      set: async (k, v, ttl) => {
        await setSpy(k, v, ttl);
        await inner.set(k, v, ttl);
      },
    };
    const service = createMapsService({ provider: stubProvider({ getPlaceDetails }), cache });

    expect(await service.getPlaceDetails('p1')).toEqual(await service.getPlaceDetails('p1'));
    expect(getPlaceDetails).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]?.[2]).toBe(MAPS_CACHE_TTL_SECONDS.placeDetails);
  });

  it('caches reverse geocode by rounded ~11m cell while returning exact caller coordinates', async () => {
    const reverseGeocode = jest.fn<MapsProvider['reverseGeocode']>().mockResolvedValue({
      placeId: 'p1',
      address: 'Adajan, Surat',
      location: [72.79331, 21.19591],
    });
    const cache = new InMemoryMapsCache();
    const service = createMapsService({ provider: stubProvider({ reverseGeocode }), cache });

    await service.reverseGeocode({ lat: 21.19591, lng: 72.79331 });
    const hit = await service.reverseGeocode({ lat: 21.19594, lng: 72.79334 });

    expect(reverseGeocode).toHaveBeenCalledTimes(1);
    expect(hit).toEqual({
      placeId: 'p1',
      address: 'Adajan, Surat',
      location: [72.79334, 21.19594], // preserves caller's exact coordinates in GeoJSON order
    });
  });
});
