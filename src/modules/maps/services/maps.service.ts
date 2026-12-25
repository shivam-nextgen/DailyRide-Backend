import { createHash } from 'node:crypto';
import type {
  GeocodedAddress,
  MapsProvider,
  PlaceDetails,
  PlacePrediction,
} from '@/services/maps/maps-provider.js';
import type { MapsCache, MapsService } from '../interfaces/maps.interface.js';

/** Cache TTL durations in seconds tuned to balance freshness with Maps API quota savings. */
export const MAPS_CACHE_TTL_SECONDS = {
  autocomplete: 5 * 60,
  placeDetails: 24 * 60 * 60,
  reverseGeocode: 60 * 60,
} as const;

function hashKey(prefix: string, payload: string): string {
  return `${prefix}:${createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

function roundCoord(value: number, decimals: number): string {
  const rounded = Number(value.toFixed(decimals));
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/**
 * Creates the Maps proxy service handling autocomplete, place details, and reverse geocoding
 * with SHA-256 hashed cache keys and coordinate bucketing.
 */
export function createMapsService(deps: {
  provider: MapsProvider;
  cache?: MapsCache;
}): MapsService {
  const { provider, cache } = deps;

  return {
    async autocomplete(query) {
      const hasBias = query.lat !== undefined && query.lng !== undefined;
      const cacheKey = hashKey(
        'ac',
        [
          query.q.toLowerCase(),
          hasBias ? roundCoord(query.lat!, 2) : '',
          hasBias ? roundCoord(query.lng!, 2) : '',
          String(query.radius_m),
          String(query.limit),
        ].join('|'),
      );

      if (cache) {
        const hit = await cache.get<PlacePrediction[]>(cacheKey);
        if (hit !== undefined) return hit;
      }

      const predictions = await provider.autocomplete({
        query: query.q,
        ...(hasBias ? { bias: [query.lng!, query.lat!] as [number, number] } : {}),
        radiusMeters: query.radius_m,
        limit: query.limit,
        ...(query.session_token ? { sessionToken: query.session_token } : {}),
      });

      if (cache) {
        await cache.set(cacheKey, predictions, MAPS_CACHE_TTL_SECONDS.autocomplete);
      }
      return predictions;
    },

    async getPlaceDetails(placeId, query) {
      const cacheKey = hashKey('pd', placeId);
      if (cache) {
        const hit = await cache.get<PlaceDetails>(cacheKey);
        if (hit !== undefined) return hit;
      }

      const details = await provider.getPlaceDetails({
        placeId,
        ...(query?.session_token ? { sessionToken: query.session_token } : {}),
      });

      if (cache) {
        await cache.set(cacheKey, details, MAPS_CACHE_TTL_SECONDS.placeDetails);
      }
      return details;
    },

    async reverseGeocode(query) {
      const cacheKey = hashKey('rg', `${roundCoord(query.lat, 4)}|${roundCoord(query.lng, 4)}`);
      if (cache) {
        const hit = await cache.get<GeocodedAddress>(cacheKey);
        if (hit !== undefined) {
          return { ...hit, location: [query.lng, query.lat] };
        }
      }

      const result = await provider.reverseGeocode({
        location: [query.lng, query.lat],
      });

      if (cache) {
        await cache.set(cacheKey, result, MAPS_CACHE_TTL_SECONDS.reverseGeocode);
      }
      return result;
    },
  };
}
