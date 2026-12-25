import {
  GEOCODE_URL,
  isAbortError,
  mapGoogleHttpError,
  parseAutocompleteSuggestions,
  parseComputeRouteResponse,
  parsePlaceDetailsResponse,
  parseReverseGeocodeResponse,
  PLACES_BASE,
  ROUTES_URL,
  toLatLngObject,
} from './google-maps-mapper.helper.js';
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
      throw mapGoogleHttpError(response.status, body, operation);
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

    return parseAutocompleteSuggestions(body, valid.limit ?? 5);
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

    return parsePlaceDetailsResponse(body, valid.placeId);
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

    return parseReverseGeocodeResponse(body, valid.location);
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

    return parseComputeRouteResponse(body, this.name);
  }
}
