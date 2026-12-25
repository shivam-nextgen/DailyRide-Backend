import { z } from 'zod';

const coordinateParam = (min: number, max: number, label: string) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce
      .number()
      .finite(`${label} must be a valid number`)
      .min(min, `${label} must be at least ${String(min)}`)
      .max(max, `${label} must be at most ${String(max)}`),
  );

const sessionTokenSchema = z
  .string()
  .trim()
  .min(8, 'session_token must be at least 8 characters')
  .max(128, 'session_token must be at most 128 characters')
  .refine((value) => !/\p{Cc}/u.test(value), 'session_token has invalid characters');

/** Query validation schema for `GET /maps/autocomplete`. */
export const autocompleteQuerySchema = z
  .object({
    q: z
      .string()
      .refine((value) => !/\p{Cc}/u.test(value), 'Query has invalid characters')
      .transform((value) => value.trim().replace(/\s+/g, ' '))
      .pipe(
        z
          .string()
          .min(2, 'Enter at least 2 characters to search')
          .max(200, 'Search query is too long'),
      ),
    lat: coordinateParam(-90, 90, 'lat').optional(),
    lng: coordinateParam(-180, 180, 'lng').optional(),
    radius_m: z.coerce.number().int().min(100).max(50_000).default(25_000),
    limit: z.coerce.number().int().min(1).max(10).default(5),
    session_token: sessionTokenSchema.optional(),
  })
  .strict()
  .superRefine((query, ctx) => {
    const hasLat = query.lat !== undefined;
    const hasLng = query.lng !== undefined;
    if (hasLat !== hasLng) {
      ctx.addIssue({
        code: 'custom',
        path: [hasLat ? 'lng' : 'lat'],
        message: 'Provide both lat and lng together',
      });
    }
  });

/** Path params validation schema for `GET /maps/place/:placeId`. */
export const placeIdParamsSchema = z
  .object({
    placeId: z
      .string()
      .refine((value) => !/\p{Cc}/u.test(value), 'Invalid placeId')
      .transform((value) => value.trim())
      .pipe(z.string().min(1, 'placeId is required').max(512, 'placeId is too long')),
  })
  .strict();

/** Query validation schema for `GET /maps/place/:placeId`. */
export const placeDetailsQuerySchema = z
  .object({
    session_token: sessionTokenSchema.optional(),
  })
  .strict();

/** Query validation schema for `GET /maps/reverse-geocode`. */
export const reverseGeocodeQuerySchema = z
  .object({
    lat: coordinateParam(-90, 90, 'lat'),
    lng: coordinateParam(-180, 180, 'lng'),
  })
  .strict();

export type AutocompleteQuery = z.output<typeof autocompleteQuerySchema>;
export type PlaceIdParams = z.output<typeof placeIdParamsSchema>;
export type PlaceDetailsQuery = z.output<typeof placeDetailsQuerySchema>;
export type ReverseGeocodeQuery = z.output<typeof reverseGeocodeQuerySchema>;
