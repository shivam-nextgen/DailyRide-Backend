import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { createRouteLimit } from '../../middlewares/rate-limit.js';
import { validate } from '../../middlewares/validate.js';
import { InMemoryRateLimiter, type RateLimiter } from '../../services/rate-limiter.js';
import { successBody } from '../../utils/response.js';
import type { MapsService } from './maps.service.js';
import {
  autocompleteQuerySchema,
  placeDetailsQuerySchema,
  placeIdParamsSchema,
  reverseGeocodeQuerySchema,
  type AutocompleteQuery,
  type PlaceDetailsQuery,
  type PlaceIdParams,
  type ReverseGeocodeQuery,
} from './maps.validation.js';

export interface MapsRouterDependencies {
  maps: MapsService;
  /** Requires a valid passenger or driver access token and sets `req.auth`. */
  authenticate: RequestHandler;
  limiter: RateLimiter;
  /** Per-user Maps API requests allowed per minute. Protects paid Google Maps quota. */
  rateLimitPerMinute: number;
}

function rateLimitKey(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/**
 * Server-side Maps proxy endpoints: place autocomplete, place details, and reverse geocoding.
 * Routes only wire middleware and call the service. No API key is ever exposed to clients.
 */
export function createMapsRouter({
  maps,
  authenticate,
  limiter,
  rateLimitPerMinute,
}: MapsRouterDependencies): Router {
  const router = Router();
  const usersOnly = requireUserRole('passenger', 'driver');
  const limit = createRouteLimit(limiter, {
    name: 'maps-search',
    limit: rateLimitPerMinute,
    windowSeconds: 60,
    key: (req) => rateLimitKey(req.auth),
  });

  router.get(
    '/maps/autocomplete',
    authenticate,
    usersOnly,
    limit,
    validate({ query: autocompleteQuerySchema }),
    async (req, res) => {
      const predictions = await maps.autocomplete(req.query as unknown as AutocompleteQuery);
      res.status(200).json(successBody(predictions, 'OK'));
    },
  );

  router.get(
    '/maps/place/:placeId',
    authenticate,
    usersOnly,
    limit,
    validate({ params: placeIdParamsSchema, query: placeDetailsQuerySchema }),
    async (req, res) => {
      const { placeId } = req.params as unknown as PlaceIdParams;
      const query = req.query as unknown as PlaceDetailsQuery;
      const place = await maps.getPlaceDetails(placeId, query);
      res.status(200).json(successBody(place, 'OK'));
    },
  );

  router.get(
    '/maps/reverse-geocode',
    authenticate,
    usersOnly,
    limit,
    validate({ query: reverseGeocodeQuerySchema }),
    async (req, res) => {
      const result = await maps.reverseGeocode(req.query as unknown as ReverseGeocodeQuery);
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without Redis or a Maps provider. Never serves requests. */
export function inertMapsDependencies(): MapsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert maps dependencies cannot handle requests');
  };
  return {
    maps: {
      autocomplete: unavailable,
      getPlaceDetails: unavailable,
      reverseGeocode: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert maps dependencies cannot handle requests'));
    },
    limiter: new InMemoryRateLimiter(),
    rateLimitPerMinute: 1,
  };
}
