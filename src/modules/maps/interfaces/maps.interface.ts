import type { RequestHandler } from 'express';
import type {
  GeocodedAddress,
  PlaceDetails,
  PlacePrediction,
} from '@/services/maps/maps-provider.js';
import type { RateLimiter } from '@/services/rate-limiter.js';
import type {
  AutocompleteQuery,
  PlaceDetailsQuery,
  ReverseGeocodeQuery,
} from '../validations/maps.validation.js';

/** Minimal Redis client contract required for Maps cache-aside lookups. */
export interface MapsCacheRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: 'EX', ttlSeconds: number): Promise<unknown>;
}

/** Cache store interface for non-authoritative Maps lookup responses. */
export interface MapsCache {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

/** Public Maps proxy service protecting provider API keys and quota via caching. */
export interface MapsService {
  autocomplete(query: AutocompleteQuery): Promise<PlacePrediction[]>;
  getPlaceDetails(placeId: string, query?: PlaceDetailsQuery): Promise<PlaceDetails>;
  reverseGeocode(query: ReverseGeocodeQuery): Promise<GeocodedAddress>;
}

/** Dependencies required to mount the Maps HTTP router. */
export interface MapsRouterDependencies {
  maps: MapsService;
  /** Requires a valid passenger or driver access token and sets `req.auth`. */
  authenticate: RequestHandler;
  limiter: RateLimiter;
  /** Per-user Maps requests permitted per minute to guard provider quota. */
  rateLimitPerMinute: number;
}
