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

/** Default Surat sample places used in development and tests. Coordinates are `[longitude, latitude]`. */
const DEFAULT_PLACES: readonly PlaceDetails[] = [
  {
    placeId: 'fake-surat-station',
    name: 'Surat Railway Station',
    address: 'Surat Railway Station, Varachha, Surat, Gujarat, India',
    location: [72.8407, 21.2049],
  },
  {
    placeId: 'fake-surat-adajan',
    name: 'Adajan Patia',
    address: 'Adajan Patia, Adajan, Surat, Gujarat, India',
    location: [72.7933, 21.1959],
  },
  {
    placeId: 'fake-surat-vesu',
    name: 'Vesu VIP Road',
    address: 'VIP Road, Vesu, Surat, Gujarat, India',
    location: [72.7711, 21.1418],
  },
  {
    placeId: 'fake-surat-airport',
    name: 'Surat International Airport',
    address: 'Dumas Road, Magdalla, Surat, Gujarat, India',
    location: [72.7418, 21.1141],
  },
];

const EARTH_RADIUS_METERS = 6_371_000;
const ASSUMED_SPEED_METERS_PER_SECOND = 8.33; // ~30 km/h city average
const ROAD_FACTOR = 1.25;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function haversineMeters(from: LngLat, to: LngLat): number {
  const [lng1, lat1] = from;
  const [lng2, lat2] = to;
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)));
}

function encodeSigned(value: number): string {
  let encoded = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (encoded >= 0x20) {
    out += String.fromCharCode((0x20 | (encoded & 0x1f)) + 63);
    encoded >>= 5;
  }
  out += String.fromCharCode(encoded + 63);
  return out;
}

/** Minimal Google encoded-polyline writer so the fake route carries a decodable polyline. */
function encodeFakePolyline(points: readonly LngLat[]): string {
  let prevLat = 0;
  let prevLng = 0;
  let out = '';
  for (const [lng, lat] of points) {
    const scaledLat = Math.round(lat * 1e5);
    const scaledLng = Math.round(lng * 1e5);
    out += encodeSigned(scaledLat - prevLat) + encodeSigned(scaledLng - prevLng);
    prevLat = scaledLat;
    prevLng = scaledLng;
  }
  return out;
}

/**
 * Development and test stand-in for Google Maps. Performs no network calls, validates all inputs
 * with the same Zod schemas as real adapters, and returns deterministic Surat-based results.
 * Rejected in production by `env.ts`.
 */
export class FakeMapsProvider implements MapsProvider {
  readonly name = 'fake';
  private readonly places: Map<string, PlaceDetails>;

  constructor(places: readonly PlaceDetails[] = DEFAULT_PLACES) {
    this.places = new Map(places.map((place) => [place.placeId, place]));
  }

  autocomplete(
    input: AutocompleteInput,
    _options: MapsCallOptions = {},
  ): Promise<PlacePrediction[]> {
    const valid = parseMapsInput(autocompleteInputSchema, input, 'autocomplete');
    const needle = valid.query.toLowerCase();
    const limit = valid.limit ?? 5;
    const matches = [...this.places.values()]
      .filter(
        (place) =>
          place.name.toLowerCase().includes(needle) || place.address.toLowerCase().includes(needle),
      )
      .slice(0, limit)
      .map((place): PlacePrediction => ({
        placeId: place.placeId,
        description: place.address,
        mainText: place.name,
        secondaryText: place.address,
      }));
    return Promise.resolve(matches);
  }

  getPlaceDetails(input: PlaceDetailsInput, _options: MapsCallOptions = {}): Promise<PlaceDetails> {
    const valid = parseMapsInput(placeDetailsInputSchema, input, 'place_details');
    const place = this.places.get(valid.placeId);
    if (!place) {
      return Promise.reject(new MapsProviderError('NOT_FOUND', 'Place not found'));
    }
    return Promise.resolve(place);
  }

  reverseGeocode(
    input: ReverseGeocodeInput,
    _options: MapsCallOptions = {},
  ): Promise<GeocodedAddress> {
    const valid = parseMapsInput(reverseGeocodeInputSchema, input, 'reverse_geocode');
    let nearest: PlaceDetails | undefined;
    let bestDistance = Infinity;
    for (const place of this.places.values()) {
      const distance = haversineMeters(valid.location, place.location);
      if (distance < bestDistance) {
        bestDistance = distance;
        nearest = place;
      }
    }
    if (!nearest) {
      return Promise.resolve({
        address: `${valid.location[1].toFixed(5)}, ${valid.location[0].toFixed(5)}`,
        location: valid.location,
      });
    }
    return Promise.resolve({
      address: nearest.address,
      placeId: nearest.placeId,
      location: valid.location,
    });
  }

  computeRoute(input: ComputeRouteInput, _options: MapsCallOptions = {}): Promise<ComputedRoute> {
    const valid = parseMapsInput(computeRouteInputSchema, input, 'compute_route');
    const points: LngLat[] = [valid.origin, ...(valid.waypoints ?? []), valid.destination];
    let straightMeters = 0;
    for (let i = 1; i < points.length; i += 1) {
      straightMeters += haversineMeters(points[i - 1]!, points[i]!);
    }
    const distanceMeters = Math.max(100, Math.round(straightMeters * ROAD_FACTOR));
    const durationSeconds = Math.max(
      30,
      Math.round(distanceMeters / ASSUMED_SPEED_METERS_PER_SECOND),
    );
    return Promise.resolve({
      encodedPolyline: encodeFakePolyline(points),
      distanceMeters,
      durationSeconds,
      provider: this.name,
    });
  }
}
