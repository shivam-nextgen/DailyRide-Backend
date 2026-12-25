import {
  MapsProviderError,
  type ComputedRoute,
  type GeocodedAddress,
  type LngLat,
  type PlaceDetails,
  type PlacePrediction,
} from './maps-provider.js';

export const PLACES_BASE = 'https://places.googleapis.com/v1';
export const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
export const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';

/** Checks whether a thrown error represents an HTTP fetch timeout or abort cancellation. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** Converts `[lng, lat]` GeoJSON coordinates into Google APIs `{ latitude, longitude }`. */
export function toLatLngObject([longitude, latitude]: LngLat): {
  latitude: number;
  longitude: number;
} {
  return { latitude, longitude };
}

/** Validates and converts a Google `{ latitude, longitude }` object into `[lng, lat]`. */
export function toGeoJsonPoint(location: unknown): LngLat | undefined {
  if (typeof location !== 'object' || location === null) return undefined;
  const record = location as Record<string, unknown>;
  const lat = record['latitude'];
  const lng = record['longitude'];
  if (typeof lat !== 'number' || typeof lng !== 'number') return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return undefined;
  return [lng, lat];
}

/** Parses Google Routes protobuf duration strings (e.g. `"123s"`) into integer seconds. */
export function parseGoogleDurationSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : undefined;
}

function extractGoogleErrorStatus(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const error = (body as Record<string, unknown>)['error'];
  if (typeof error !== 'object' || error === null) return undefined;
  const status = (error as Record<string, unknown>)['status'];
  return typeof status === 'string' ? status : undefined;
}

/** Maps non-2xx Google Maps HTTP/RPC status responses to safe domain `MapsProviderError`s. */
export function mapGoogleHttpError(
  status: number,
  body: unknown,
  operation: string,
): MapsProviderError {
  const googleStatus = extractGoogleErrorStatus(body);
  if (status === 429 || googleStatus === 'RESOURCE_EXHAUSTED') {
    // Google returns RESOURCE_EXHAUSTED for both daily quota exhaustion and QPS spikes.
    // Treat HTTP 429 with RESOURCE_EXHAUSTED message referencing quota as non-retryable QUOTA_EXCEEDED.
    const rawError =
      typeof body === 'object' && body !== null
        ? ((body as Record<string, unknown>)['error'] as Record<string, unknown> | undefined)
        : undefined;
    const message = typeof rawError?.['message'] === 'string' ? rawError['message'] : '';
    if (/daily|billing|quota.*exceeded/i.test(message)) {
      return new MapsProviderError('QUOTA_EXCEEDED', `Google Maps ${operation} quota exceeded`);
    }
    return new MapsProviderError('RATE_LIMITED', `Google Maps ${operation} rate limited`);
  }
  if (status === 404 || googleStatus === 'NOT_FOUND') {
    return new MapsProviderError('NOT_FOUND', `Google Maps ${operation} target not found`);
  }
  if (status === 400 || googleStatus === 'INVALID_ARGUMENT') {
    return new MapsProviderError('INVALID_INPUT', `Google Maps ${operation} rejected input`);
  }
  if (
    status === 401 ||
    status === 403 ||
    googleStatus === 'PERMISSION_DENIED' ||
    googleStatus === 'UNAUTHENTICATED'
  ) {
    return new MapsProviderError('REJECTED', `Google Maps ${operation} access denied`);
  }
  if (status >= 500) {
    return new MapsProviderError(
      'UNAVAILABLE',
      `Google Maps ${operation} failed with status ${String(status)}`,
    );
  }
  return new MapsProviderError(
    'REJECTED',
    `Google Maps ${operation} failed with status ${String(status)}`,
  );
}

/** Extracts bounded `PlacePrediction` items from a Google Places Autocomplete response. */
export function parseAutocompleteSuggestions(body: unknown, limit: number): PlacePrediction[] {
  const suggestions =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)['suggestions']
      : undefined;
  if (!Array.isArray(suggestions)) return [];

  const predictions: PlacePrediction[] = [];
  for (const item of suggestions) {
    if (predictions.length >= limit) break;
    if (typeof item !== 'object' || item === null) continue;
    const prediction = (item as Record<string, unknown>)['placePrediction'];
    if (typeof prediction !== 'object' || prediction === null) continue;
    const pred = prediction as Record<string, unknown>;
    const placeId = typeof pred['placeId'] === 'string' ? pred['placeId'] : undefined;
    if (!placeId) continue;
    const text = pred['text'] as Record<string, unknown> | undefined;
    const structured = pred['structuredFormat'] as Record<string, unknown> | undefined;
    const mainObj = structured?.['mainText'] as Record<string, unknown> | undefined;
    const secondaryObj = structured?.['secondaryText'] as Record<string, unknown> | undefined;
    const description = typeof text?.['text'] === 'string' ? text['text'] : '';
    const mainText = typeof mainObj?.['text'] === 'string' ? mainObj['text'] : description;
    const secondaryText =
      typeof secondaryObj?.['text'] === 'string' ? secondaryObj['text'] : undefined;
    predictions.push({
      placeId,
      description,
      mainText,
      ...(secondaryText ? { secondaryText } : {}),
    });
  }
  return predictions;
}

/** Parses and validates a Google Places Details payload into a normalized `PlaceDetails` object. */
export function parsePlaceDetailsResponse(body: unknown, fallbackPlaceId: string): PlaceDetails {
  if (typeof body !== 'object' || body === null) {
    throw new MapsProviderError('UNAVAILABLE', 'Malformed Google Maps place details response');
  }
  const record = body as Record<string, unknown>;
  const location = toGeoJsonPoint(record['location']);
  if (!location) {
    throw new MapsProviderError('UNAVAILABLE', 'Google Maps place details missing location');
  }
  const displayName = record['displayName'] as Record<string, unknown> | undefined;
  const address = typeof record['formattedAddress'] === 'string' ? record['formattedAddress'] : '';
  const name = typeof displayName?.['text'] === 'string' ? displayName['text'] : address;
  return {
    placeId: typeof record['id'] === 'string' ? record['id'] : fallbackPlaceId,
    name,
    address,
    location,
  };
}

/** Parses and validates a Google Geocoding JSON response into a `GeocodedAddress`. */
export function parseReverseGeocodeResponse(body: unknown, location: LngLat): GeocodedAddress {
  if (typeof body !== 'object' || body === null) {
    throw new MapsProviderError('UNAVAILABLE', 'Malformed Google Maps geocode response');
  }
  const record = body as Record<string, unknown>;
  const status = record['status'];
  if (status === 'ZERO_RESULTS') {
    throw new MapsProviderError('ZERO_RESULTS', 'No address found for this location');
  }
  if (status === 'OVER_DAILY_LIMIT' || status === 'OVER_QUERY_LIMIT') {
    throw new MapsProviderError('QUOTA_EXCEEDED', 'Google Maps geocoding quota exceeded');
  }
  if (status === 'REQUEST_DENIED') {
    throw new MapsProviderError('REJECTED', 'Google Maps geocoding request denied');
  }
  if (status === 'INVALID_REQUEST') {
    throw new MapsProviderError('INVALID_INPUT', 'Google Maps rejected geocode coordinates');
  }
  if (status !== 'OK') {
    throw new MapsProviderError('UNAVAILABLE', 'Google Maps geocoding failed');
  }

  const results = record['results'];
  const first =
    Array.isArray(results) && typeof results[0] === 'object' && results[0] !== null
      ? (results[0] as Record<string, unknown>)
      : undefined;
  if (!first || typeof first['formatted_address'] !== 'string') {
    throw new MapsProviderError('ZERO_RESULTS', 'No address found for this location');
  }
  const placeId = typeof first['place_id'] === 'string' ? first['place_id'] : undefined;
  return {
    address: first['formatted_address'],
    location,
    ...(placeId ? { placeId } : {}),
  };
}

/** Parses and validates a Google Routes API response into a canonical `ComputedRoute`. */
export function parseComputeRouteResponse(body: unknown, providerName: string): ComputedRoute {
  const routes =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)['routes']
      : undefined;
  const first =
    Array.isArray(routes) && typeof routes[0] === 'object' && routes[0] !== null
      ? (routes[0] as Record<string, unknown>)
      : undefined;
  if (!first) {
    throw new MapsProviderError('ZERO_RESULTS', 'No route found between origin and destination');
  }

  const polyline = first['polyline'] as Record<string, unknown> | undefined;
  const encodedPolyline =
    typeof polyline?.['encodedPolyline'] === 'string' ? polyline['encodedPolyline'] : undefined;
  const distanceMeters =
    typeof first['distanceMeters'] === 'number' && Number.isFinite(first['distanceMeters'])
      ? Math.round(first['distanceMeters'])
      : undefined;
  const durationSeconds = parseGoogleDurationSeconds(first['duration']);

  if (!encodedPolyline || distanceMeters === undefined || durationSeconds === undefined) {
    throw new MapsProviderError('UNAVAILABLE', 'Malformed Google Maps route response');
  }

  return {
    encodedPolyline,
    distanceMeters,
    durationSeconds,
    provider: providerName,
  };
}
