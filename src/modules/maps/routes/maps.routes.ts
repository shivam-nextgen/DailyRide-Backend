import { Router } from 'express';
import {
  createRouteLimit,
  getAuthenticatedUserId,
  requireUserRole,
  validate,
} from '@/middlewares/index.js';
import { InMemoryRateLimiter } from '@/services/rate-limiter.js';
import { createMapsController } from '../controllers/maps.controller.js';
import type { MapsRouterDependencies } from '../interfaces/maps.interface.js';
import {
  autocompleteQuerySchema,
  placeDetailsQuerySchema,
  placeIdParamsSchema,
  reverseGeocodeQuerySchema,
} from '../validations/maps.validation.js';

/**
 * Flat Express router exposing Maps autocomplete, place details, and reverse geocoding
 * behind per-user rate limiting so provider API keys are never exposed to clients.
 */
export function createMapsRouter({
  maps,
  authenticate,
  limiter,
  rateLimitPerMinute,
}: MapsRouterDependencies): Router {
  const router = Router();
  const controller = createMapsController(maps);
  const usersOnly = requireUserRole('passenger', 'driver');
  const limit = createRouteLimit(limiter, {
    name: 'maps-search',
    limit: rateLimitPerMinute,
    windowSeconds: 60,
    key: (req) => getAuthenticatedUserId(req),
  });

  router.get(
    '/maps/autocomplete',
    authenticate,
    usersOnly,
    limit,
    validate({ query: autocompleteQuerySchema }),
    controller.autocomplete,
  );

  router.get(
    '/maps/place/:placeId',
    authenticate,
    usersOnly,
    limit,
    validate({ params: placeIdParamsSchema, query: placeDetailsQuerySchema }),
    controller.getPlaceDetails,
  );

  router.get(
    '/maps/reverse-geocode',
    authenticate,
    usersOnly,
    limit,
    validate({ query: reverseGeocodeQuerySchema }),
    controller.reverseGeocode,
  );

  return router;
}

/**
 * Inert Maps router dependencies for OpenAPI route inspection without Redis or a Maps provider.
 * Never serves live requests.
 */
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
