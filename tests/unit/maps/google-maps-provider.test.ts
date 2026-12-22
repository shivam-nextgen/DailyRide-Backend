import { jest } from '@jest/globals';
import { GoogleMapsProvider } from '../../../src/services/maps/google-maps-provider.js';
import { MapsProviderError } from '../../../src/services/maps/maps-provider.js';

const API_KEY = 'secret-google-maps-key-12345';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('GoogleMapsProvider', () => {
  it('refuses an empty API key', () => {
    expect(() => new GoogleMapsProvider({ apiKey: '   ' })).toThrow(/non-empty apiKey/);
  });

  it('calls Places Autocomplete (New) with India filter, field mask, and lat/lng bias conversion', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        suggestions: [
          {
            placePrediction: {
              placeId: 'ChIJ1',
              text: { text: 'Surat Railway Station, Gujarat' },
              structuredFormat: {
                mainText: { text: 'Surat Railway Station' },
                secondaryText: { text: 'Varachha, Surat' },
              },
            },
          },
          {
            placePrediction: {
              placeId: 'ChIJ2',
              text: { text: 'Adajan, Surat' },
            },
          },
        ],
      }),
    );

    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    const controller = new AbortController();
    const results = await provider.autocomplete(
      {
        query: 'Surat',
        bias: [72.8311, 21.1702], // GeoJSON [lng, lat]
        radiusMeters: 15_000,
        limit: 1,
        sessionToken: 'session-token-123',
      },
      { signal: controller.signal },
    );

    expect(results).toEqual([
      {
        placeId: 'ChIJ1',
        description: 'Surat Railway Station, Gujarat',
        mainText: 'Surat Railway Station',
        secondaryText: 'Varachha, Surat',
      },
    ]);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBe(controller.signal);
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Goog-Api-Key']).toBe(API_KEY);
    expect(headers['X-Goog-FieldMask']).toContain('placeId');
    expect(typeof init?.body).toBe('string');
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    expect(body['includedRegionCodes']).toEqual(['IN']);
    expect(body['sessionToken']).toBe('session-token-123');
    expect(body['locationBias']).toEqual({
      circle: { center: { latitude: 21.1702, longitude: 72.8311 }, radius: 15_000 },
    });
  });

  it('calls Place Details (New) and converts Google location back to GeoJSON [lng, lat]', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        id: 'ChIJ1',
        displayName: { text: 'Vesu VIP Road' },
        formattedAddress: 'VIP Road, Vesu, Surat',
        location: { latitude: 21.1418, longitude: 72.7711 },
      }),
    );

    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    const place = await provider.getPlaceDetails({
      placeId: 'ChIJ1',
      sessionToken: 'session-token-123',
    });

    expect(place).toEqual({
      placeId: 'ChIJ1',
      name: 'Vesu VIP Road',
      address: 'VIP Road, Vesu, Surat',
      location: [72.7711, 21.1418], // GeoJSON [lng, lat]
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(
      'https://places.googleapis.com/v1/places/ChIJ1?sessionToken=session-token-123',
    );
    expect(init?.method).toBe('GET');
  });

  it('calls Geocoding API with lat,lng query order and hides the API key on failures', async () => {
    const fetchFn = jest
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'OK',
          results: [{ place_id: 'ChIJ_geo', formatted_address: 'Adajan, Surat, Gujarat' }],
        }),
      )
      .mockRejectedValueOnce(
        new Error(`failed fetching https://maps.googleapis.com?key=${API_KEY}`),
      );

    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    const result = await provider.reverseGeocode({ location: [72.7933, 21.1959] });
    expect(result).toEqual({
      placeId: 'ChIJ_geo',
      address: 'Adajan, Surat, Gujarat',
      location: [72.7933, 21.1959],
    });
    const [url] = fetchFn.mock.calls[0]!;
    const parsed = new URL(url);
    expect(parsed.searchParams.get('latlng')).toBe('21.1959,72.7933');
    expect(parsed.searchParams.get('key')).toBe(API_KEY);

    const err = (await provider
      .reverseGeocode({ location: [72.7933, 21.1959] })
      .catch((e: unknown) => e)) as MapsProviderError;
    expect(err).toBeInstanceOf(MapsProviderError);
    expect(err.code).toBe('UNAVAILABLE');
    expect(err.message).not.toContain(API_KEY);
    expect(err.cause).toBeUndefined();
  });

  it('calls Routes API v2 with intermediates and parses duration strings', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        routes: [
          {
            distanceMeters: 12450.6,
            duration: '1542.4s',
            polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC' },
          },
        ],
      }),
    );

    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    const route = await provider.computeRoute({
      origin: [72.8407, 21.2049],
      waypoints: [[72.7933, 21.1959]],
      destination: [72.7418, 21.1141],
    });

    expect(route).toEqual({
      encodedPolyline: '_p~iF~ps|U_ulLnnqC',
      distanceMeters: 12451,
      durationSeconds: 1542,
      provider: 'google',
    });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    expect(body['routingPreference']).toBe('TRAFFIC_UNAWARE');
    expect(body['origin']).toEqual({
      location: { latLng: { latitude: 21.2049, longitude: 72.8407 } },
    });
    expect(body['intermediates']).toEqual([
      { location: { latLng: { latitude: 21.1959, longitude: 72.7933 } } },
    ]);
    expect(body['destination']).toEqual({
      location: { latLng: { latitude: 21.1141, longitude: 72.7418 } },
    });
  });

  it.each([
    [
      429,
      { error: { status: 'RESOURCE_EXHAUSTED', message: 'Daily quota exceeded for billing' } },
      'QUOTA_EXCEEDED',
      false,
    ],
    [
      429,
      { error: { status: 'RESOURCE_EXHAUSTED', message: 'Queries per minute limit hit' } },
      'RATE_LIMITED',
      true,
    ],
    [403, { error: { status: 'PERMISSION_DENIED' } }, 'REJECTED', false],
    [401, { error: { status: 'UNAUTHENTICATED' } }, 'REJECTED', false],
    [404, { error: { status: 'NOT_FOUND' } }, 'NOT_FOUND', false],
    [400, { error: { status: 'INVALID_ARGUMENT' } }, 'INVALID_INPUT', false],
    [503, {}, 'UNAVAILABLE', true],
  ] as const)(
    'maps HTTP %i responses to %s (retryable=%s) without leaking the API key',
    async (status, body, expectedCode, retryable) => {
      const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(jsonResponse(body, status));
      const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
      const err = (await provider
        .computeRoute({ origin: [72.8, 21.2], destination: [72.7, 21.1] })
        .catch((e: unknown) => e)) as MapsProviderError;
      expect(err).toBeInstanceOf(MapsProviderError);
      expect(err.code).toBe(expectedCode);
      expect(err.retryable).toBe(retryable);
      expect(err.message).not.toContain(API_KEY);
    },
  );

  it('maps Geocoding status strings properly', async () => {
    const cases = [
      ['ZERO_RESULTS', 'ZERO_RESULTS', false],
      ['OVER_DAILY_LIMIT', 'QUOTA_EXCEEDED', false],
      ['REQUEST_DENIED', 'REJECTED', false],
      ['INVALID_REQUEST', 'INVALID_INPUT', false],
      ['UNKNOWN_ERROR', 'UNAVAILABLE', true],
    ] as const;
    for (const [status, code, retryable] of cases) {
      const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(jsonResponse({ status }));
      const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
      await expect(provider.reverseGeocode({ location: [72.8, 21.2] })).rejects.toMatchObject({
        code,
        retryable,
      });
    }
  });

  it('throws ZERO_RESULTS when Routes API returns an empty routes list', async () => {
    const fetchFn = jest.fn<typeof fetch>().mockResolvedValue(jsonResponse({ routes: [] }));
    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    await expect(
      provider.computeRoute({ origin: [72.8, 21.2], destination: [72.7, 21.1] }),
    ).rejects.toMatchObject({ code: 'ZERO_RESULTS', retryable: false });
  });

  it('validates coordinates before making any network call', async () => {
    const fetchFn = jest.fn<typeof fetch>();
    const provider = new GoogleMapsProvider({ apiKey: API_KEY, fetchFn });
    await expect(provider.reverseGeocode({ location: [200, 21.2] })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      retryable: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
