import { z } from 'zod';

/**
 * Boundary between Daily Ride and a maps provider (Google Maps or the development fake).
 *
 * All coordinates across this interface follow GeoJSON order: `[longitude, latitude]`.
 * Adapters translate to/from provider-specific formats (for example Google's `lat,lng` or
 * `{ latitude, longitude }`) so swapped coordinates never leak into business logic.
 */

export const lngLatSchema = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);
export type LngLat = z.infer<typeof lngLatSchema>;

export const mapsOperationSchema = z.enum([
  'autocomplete',
  'place_details',
  'reverse_geocode',
  'compute_route',
]);
export type MapsOperation = z.infer<typeof mapsOperationSchema>;

export const autocompleteInputSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    /** Optional bias point in GeoJSON `[longitude, latitude]` order. */
    bias: lngLatSchema.optional(),
    /** Search bias radius around `bias` in meters. */
    radiusMeters: z.number().int().min(100).max(50_000).optional(),
    limit: z.number().int().min(1).max(10).optional(),
    /** Optional ISO 3166-1 alpha-2 country restrictions. Defaults to `['IN']`. */
    regionCodes: z
      .array(z.string().regex(/^[A-Z]{2}$/))
      .min(1)
      .max(5)
      .optional(),
    /** Client-supplied session token for Places billing grouping. */
    sessionToken: z.string().min(8).max(128).optional(),
  })
  .strict();
export type AutocompleteInput = z.infer<typeof autocompleteInputSchema>;

export interface PlacePrediction {
  placeId: string;
  description: string;
  mainText: string;
  secondaryText?: string;
}

export const placeDetailsInputSchema = z
  .object({
    placeId: z.string().trim().min(1).max(512),
    sessionToken: z.string().min(8).max(128).optional(),
  })
  .strict();
export type PlaceDetailsInput = z.infer<typeof placeDetailsInputSchema>;

export interface PlaceDetails {
  placeId: string;
  name: string;
  address: string;
  /** GeoJSON `[longitude, latitude]`. */
  location: LngLat;
}

export const reverseGeocodeInputSchema = z
  .object({
    /** GeoJSON `[longitude, latitude]`. */
    location: lngLatSchema,
  })
  .strict();
export type ReverseGeocodeInput = z.infer<typeof reverseGeocodeInputSchema>;

export interface GeocodedAddress {
  address: string;
  placeId?: string;
  /** GeoJSON `[longitude, latitude]`. */
  location: LngLat;
}

export const computeRouteInputSchema = z
  .object({
    origin: lngLatSchema,
    destination: lngLatSchema,
    waypoints: z.array(lngLatSchema).max(20).optional(),
  })
  .strict();
export type ComputeRouteInput = z.infer<typeof computeRouteInputSchema>;

export interface ComputedRoute {
  encodedPolyline: string;
  distanceMeters: number;
  durationSeconds: number;
  provider: string;
}

export interface MapsCallOptions {
  /** Aborted when the attempt timed out. Adapters should pass it to their HTTP call. */
  signal?: AbortSignal;
}

export interface MapsProvider {
  readonly name: string;
  autocomplete(input: AutocompleteInput, options?: MapsCallOptions): Promise<PlacePrediction[]>;
  getPlaceDetails(input: PlaceDetailsInput, options?: MapsCallOptions): Promise<PlaceDetails>;
  reverseGeocode(input: ReverseGeocodeInput, options?: MapsCallOptions): Promise<GeocodedAddress>;
  computeRoute(input: ComputeRouteInput, options?: MapsCallOptions): Promise<ComputedRoute>;
}

/** Stable codes adapters throw, so retry, circuit-breaker and HTTP mapping stay provider-agnostic. */
export type MapsErrorCode =
  | 'INVALID_INPUT' // malformed input or coordinates (caller bug or bad user request)
  | 'NOT_FOUND' // unknown place ID
  | 'ZERO_RESULTS' // valid request, no matching address or route
  | 'QUOTA_EXCEEDED' // daily/billing quota exhausted (do not retry immediately)
  | 'RATE_LIMITED' // transient per-second throttle
  | 'REJECTED' // bad API key, billing disabled, or request denied
  | 'UNAVAILABLE' // transient provider or network error
  | 'TIMEOUT' // attempt exceeded deadline
  | 'CIRCUIT_OPEN' // circuit breaker is open, failing fast without calling the provider
  | 'UNEXPECTED'; // anything else

const RETRYABLE_BY_DEFAULT: Readonly<Record<MapsErrorCode, boolean>> = {
  INVALID_INPUT: false,
  NOT_FOUND: false,
  ZERO_RESULTS: false,
  QUOTA_EXCEEDED: false,
  RATE_LIMITED: true,
  REJECTED: false,
  UNAVAILABLE: true,
  TIMEOUT: true,
  CIRCUIT_OPEN: false,
  UNEXPECTED: false,
};

/**
 * Error thrown by Maps adapters. Messages must never contain the API key, full request URLs with
 * credentials, or raw user queries that could carry PII.
 */
export class MapsProviderError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: MapsErrorCode,
    message: string,
    options: { retryable?: boolean; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'MapsProviderError';
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT[code];
  }
}

export function parseMapsInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
  label: string,
): z.output<TSchema> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields = [
      ...new Set(result.error.issues.map((issue) => issue.path.join('.') || `(${label})`)),
    ];
    throw new MapsProviderError('INVALID_INPUT', `Invalid ${label} input: ${fields.join(', ')}`);
  }
  return result.data;
}
