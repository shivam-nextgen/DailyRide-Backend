import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { RecurringRideService } from './recurring-ride.service.js';
import {
  createRecurringRideBodySchema,
  type CreateRecurringRideBody,
} from './recurring-ride.validation.js';
import type { RideService } from './ride.service.js';
import {
  cancelRideBodySchema,
  createRideBodySchema,
  listDriverRidesQuerySchema,
  rideParamsSchema,
  searchRidesBodySchema,
  updateRideBodySchema,
  type CancelRideBody,
  type CreateRideBody,
  type ListDriverRidesQuery,
  type SearchRidesBody,
  type UpdateRideBody,
} from './ride.validation.js';
import type { RideSearchService } from './search-availability.service.js';

export interface RideRouterDependencies {
  rides: RideService;
  recurringRides: RecurringRideService;
  search: RideSearchService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/**
 * Driver ride publishing and listing endpoints. Only driver-app accounts get in, and another
 * driver's ride answers 404 (no IDOR).
 */
export function createRideRouter({
  rides,
  recurringRides,
  search,
  authenticate,
}: RideRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');
  const passengersOnly = requireUserRole('passenger');
  const createSchema = createRideBodySchema();
  const updateSchema = updateRideBodySchema();

  router.post(
    '/rides/search',
    authenticate,
    passengersOnly,
    validate({ body: searchRidesBodySchema }),
    async (req, res) => {
      const body = req.body as SearchRidesBody;
      const result = await search.search({
        passengerId: currentUserId(req.auth),
        pickup: body.pickup,
        drop: body.drop,
        departureAt: body.departure_at,
        seats: body.seats,
        vehicleTypes: body.vehicle_types,
        windowMinutes: body.window_minutes,
        matchRadiusMeters: body.match_radius_meters,
        page: body.page,
        limit: body.limit,
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.post(
    '/driver/rides/recurring',
    authenticate,
    driversOnly,
    validate({ body: createRecurringRideBodySchema }),
    async (req, res) => {
      const template = await recurringRides.createTemplate(
        currentUserId(req.auth),
        req.body as CreateRecurringRideBody,
      );
      res.status(201).json(successBody(template, 'Recurring ride created'));
    },
  );

  router.post(
    '/driver/rides',
    authenticate,
    driversOnly,
    validate({ body: createSchema }),
    async (req, res) => {
      const ride = await rides.create(currentUserId(req.auth), req.body as CreateRideBody);
      res.status(201).json(successBody(ride, 'Ride published'));
    },
  );

  router.get(
    '/driver/rides',
    authenticate,
    driversOnly,
    validate({ query: listDriverRidesQuerySchema }),
    async (req, res) => {
      const { status, page, limit } = req.query as unknown as ListDriverRidesQuery;
      const result = await rides.listMine(currentUserId(req.auth), {
        status,
        page: { page, limit },
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.get(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const ride = await rides.getMine(currentUserId(req.auth), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'OK'));
    },
  );

  router.put(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema, body: updateSchema }),
    async (req, res) => {
      const ride = await rides.update(
        currentUserId(req.auth),
        req.params['rideId'] as string,
        req.body as UpdateRideBody,
      );
      res.status(200).json(successBody(ride, 'Ride updated'));
    },
  );

  router.delete(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema, body: cancelRideBodySchema }),
    async (req, res) => {
      const { reason } = req.body as CancelRideBody;
      const ride = await rides.cancel(
        currentUserId(req.auth),
        req.params['rideId'] as string,
        reason,
      );
      res.status(200).json(successBody(ride, 'Ride cancelled'));
    },
  );

  router.post(
    '/driver/rides/:rideId/pause',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const ride = await rides.pause(currentUserId(req.auth), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride paused'));
    },
  );

  router.post(
    '/driver/rides/:rideId/resume',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const ride = await rides.resume(currentUserId(req.auth), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride resumed'));
    },
  );

  router.post(
    '/driver/rides/:rideId/start',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const ride = await rides.start(currentUserId(req.auth), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride started'));
    },
  );

  router.post(
    '/driver/rides/:rideId/end',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const ride = await rides.complete(currentUserId(req.auth), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride completed'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
export function inertRideDependencies(): RideRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert ride dependencies cannot handle requests');
  };
  return {
    rides: {
      create: unavailable,
      listMine: unavailable,
      getMine: unavailable,
      update: unavailable,
      pause: unavailable,
      resume: unavailable,
      cancel: unavailable,
      start: unavailable,
      complete: unavailable,
    },
    recurringRides: { createTemplate: unavailable, generateOccurrences: unavailable },
    search: { search: unavailable },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert ride dependencies cannot handle requests'));
    },
  };
}
