import { Router } from 'express';
import { requireUserRole, validate } from '@/middlewares/index.js';
import { createRideController } from '../controllers/ride.controller.js';
import type { RideRouterDependencies } from '../interfaces/rides.interface.js';
import { createRecurringRideBodySchema } from '../validations/recurring-ride.validation.js';
import {
  cancelRideBodySchema,
  createRideBodySchema,
  listDriverRidesQuerySchema,
  rideParamsSchema,
  searchRidesBodySchema,
  updateRideBodySchema,
} from '../validations/ride.validation.js';

/**
 * Flat Express router for passenger ride search and driver ride publishing/lifecycle endpoints.
 * Only authenticated users matching the route role may access them, and non-owners answer 404.
 */
export function createRideRouter({
  rides,
  recurringRides,
  search,
  authenticate,
}: RideRouterDependencies): Router {
  const router = Router();
  const controller = createRideController({ rides, recurringRides, search });
  const driversOnly = requireUserRole('driver');
  const passengersOnly = requireUserRole('passenger');
  const createSchema = createRideBodySchema();
  const updateSchema = updateRideBodySchema();

  router.post(
    '/rides/search',
    authenticate,
    passengersOnly,
    validate({ body: searchRidesBodySchema }),
    controller.searchRides,
  );

  router.post(
    '/driver/rides/recurring',
    authenticate,
    driversOnly,
    validate({ body: createRecurringRideBodySchema }),
    controller.createRecurringTemplate,
  );

  router.post(
    '/driver/rides',
    authenticate,
    driversOnly,
    validate({ body: createSchema }),
    controller.createRide,
  );

  router.get(
    '/driver/rides',
    authenticate,
    driversOnly,
    validate({ query: listDriverRidesQuerySchema }),
    controller.listDriverRides,
  );

  router.get(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    controller.getDriverRide,
  );

  router.put(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema, body: updateSchema }),
    controller.updateDriverRide,
  );

  router.delete(
    '/driver/rides/:rideId',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema, body: cancelRideBodySchema }),
    controller.cancelDriverRide,
  );

  router.post(
    '/driver/rides/:rideId/pause',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    controller.pauseDriverRide,
  );

  router.post(
    '/driver/rides/:rideId/resume',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    controller.resumeDriverRide,
  );

  router.post(
    '/driver/rides/:rideId/start',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    controller.startDriverRide,
  );

  router.post(
    '/driver/rides/:rideId/end',
    authenticate,
    driversOnly,
    validate({ params: rideParamsSchema }),
    controller.completeDriverRide,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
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
