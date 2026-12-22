import {
  autocompleteInputSchema,
  computeRouteInputSchema,
  MapsProviderError,
  parseMapsInput,
  placeDetailsInputSchema,
  reverseGeocodeInputSchema,
  type AutocompleteInput,
  type ComputedRoute,
  type ComputeRouteInput,
  type GeocodedAddress,
  type LngLat,
  type MapsCallOptions,
  type MapsProvider,
  type PlaceDetails,
  type PlaceDetailsInput,
  type PlacePrediction,
  type ReverseGeocodeInput,
} from './maps-provider.js';

export interface GoogleMapsOptions {
  apiKey: string;
  /** Default country restrictions for autocomplete. Defaults to `['IN']`. */
  defaultRegionCodes?: readonly string[];
  /** Replaces global fetch. For tests. */
  fetchFn?: typeof fetch;
}

const PLACES_BASE = 'https://places.googleapis.com/v1';
const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function toLatLngObject([longitude, latitude]: LngLat): { latitude: number; longitude: number } {
  return { latitude, longitude };
}

function toGeoJsonPoint(location: unknown): LngLat | undefined {
  if (typeof location !== 'object' || location === null) return undefined;
  const record = location as Record<string, unknown>;
  const lat = record['latitude'];
  const lng = record['longitude'];
  if (typeof lat !== 'number' || typeof lng !== 'number') return undefined;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return undefined;
  return [lng, lat];
}

function parseGoogleDurationSeconds(value: unknown): number | undefined {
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

function mapHttpError(status: number, body: unknown, operation: string): MapsProviderError {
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

/**
 * Server-side Google Maps adapter covering Places API (New), Routes API v2, and Geocoding API.
 *
 * Security notes:
 * - Never includes the API key or credentialed request URLs in thrown error messages.
 * - Uses strict `X-Goog-FieldMask` headers to avoid paying for unused response fields.
 * - Restricts autocomplete to India (`IN`) by default.
 */
export class GoogleMapsProvider implements MapsProvider {
  readonly name = 'google';
  private readonly apiKey: string;
  private readonly defaultRegionCodes: readonly string[];
  private readonly fetchFn: typeof fetch;

  constructor(options: GoogleMapsOptions) {
    if (!options.apiKey || options.apiKey.trim() === '') {
      throw new Error('GoogleMapsProvider requires a non-empty apiKey');
    }
    this.apiKey = options.apiKey;
    this.defaultRegionCodes = options.defaultRegionCodes ?? ['IN'];
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    operation: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        ...init,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw new MapsProviderError('TIMEOUT', `Google Maps ${operation} timed out`);
      }
      // Deliberately drop raw network error if it might carry a URL with `key=...`.
      throw new MapsProviderError('UNAVAILABLE', `Could not reach Google Maps for ${operation}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }

    if (!response.ok) {
      throw mapHttpError(response.status, body, operation);
    }
    return body;
  }

  async autocomplete(
    input: AutocompleteInput,
    options: MapsCallOptions = {},
  ): Promise<PlacePrediction[]> {
    const valid = parseMapsInput(autocompleteInputSchema, input, 'autocomplete');
    const requestBody: Record<string, unknown> = {
      input: valid.query,
      includedRegionCodes: valid.regionCodes ?? this.defaultRegionCodes,
    };
    if (valid.bias) {
      requestBody['locationBias'] = {
        circle: {
          center: toLatLngObject(valid.bias),
          radius: valid.radiusMeters ?? 25_000,
        },
      };
    }
    if (valid.sessionToken) {
      requestBody['sessionToken'] = valid.sessionToken;
    }

    const body = await this.requestJson(
      `${PLACES_BASE}/places:autocomplete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask':
            'suggestions.placePrediction.placeId,suggestions.placePrediction.text.text,suggestions.placePrediction.structuredFormat',
        },
        body: JSON.stringify(requestBody),
      },
      'autocomplete',
      options.signal,
    );

    const suggestions =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>)['suggestions']
        : undefined;
    if (!Array.isArray(suggestions)) return [];

    const limit = valid.limit ?? 5;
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

  async getPlaceDetails(
    input: PlaceDetailsInput,
    options: MapsCallOptions = {},
  ): Promise<PlaceDetails> {
    const valid = parseMapsInput(placeDetailsInputSchema, input, 'place_details');
    const url = new URL(`${PLACES_BASE}/places/${encodeURIComponent(valid.placeId)}`);
    if (valid.sessionToken) url.searchParams.set('sessionToken', valid.sessionToken);

    const body = await this.requestJson(
      url.toString(),
      {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': 'id,displayName,formattedAddress,location',
        },
      },
      'place_details',
      options.signal,
    );

    if (typeof body !== 'object' || body === null) {
      throw new MapsProviderError('UNAVAILABLE', 'Malformed Google Maps place details response');
    }
    const record = body as Record<string, unknown>;
    const location = toGeoJsonPoint(record['location']);
    if (!location) {
      throw new MapsProviderError('UNAVAILABLE', 'Google Maps place details missing location');
    }
    const displayName = record['displayName'] as Record<string, unknown> | undefined;
    const address =
      typeof record['formattedAddress'] === 'string' ? record['formattedAddress'] : '';
    const name = typeof displayName?.['text'] === 'string' ? displayName['text'] : address;
    return {
      placeId: typeof record['id'] === 'string' ? record['id'] : valid.placeId,
      name,
      address,
      location,
    };
  }

  async reverseGeocode(
    input: ReverseGeocodeInput,
    options: MapsCallOptions = {},
  ): Promise<GeocodedAddress> {
    const valid = parseMapsInput(reverseGeocodeInputSchema, input, 'reverse_geocode');
    const [lng, lat] = valid.location;
    const url = new URL(GEOCODE_URL);
    // Google Geocoding expects latitude first (`lat,lng`), opposite of GeoJSON `[lng, lat]`.
    url.searchParams.set('latlng', `${String(lat)},${String(lng)}`);
    url.searchParams.set('key', this.apiKey);
    url.searchParams.set('language', 'en');

    const body = await this.requestJson(
      url.toString(),
      { method: 'GET' },
      'reverse_geocode',
      options.signal,
    );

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
      location: valid.location,
      ...(placeId ? { placeId } : {}),
    };
  }

  async computeRoute(
    input: ComputeRouteInput,
    options: MapsCallOptions = {},
  ): Promise<ComputedRoute> {
    const valid = parseMapsInput(computeRouteInputSchema, input, 'compute_route');
    const requestBody: Record<string, unknown> = {
      origin: { location: { latLng: toLatLngObject(valid.origin) } },
      destination: { location: { latLng: toLatLngObject(valid.destination) } },
      travelMode: 'DRIVE',
      // Canonical ride route should not jump around with live traffic.
      routingPreference: 'TRAFFIC_UNAWARE',
      polylineQuality: 'HIGH_QUALITY',
      polylineEncoding: 'ENCODED_POLYLINE',
    };
    if (valid.waypoints && valid.waypoints.length > 0) {
      requestBody['intermediates'] = valid.waypoints.map((point) => ({
        location: { latLng: toLatLngObject(point) },
      }));
    }

    const body = await this.requestJson(
      ROUTES_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask':
            'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
        },
        body: JSON.stringify(requestBody),
      },
      'compute_route',
      options.signal,
    );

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
      provider: this.name,
    };
  }
}
