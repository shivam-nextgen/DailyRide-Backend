import { Router } from 'express';
import { requireUserRole, validate } from '@/middlewares/index.js';
import { createVehicleController } from '../controllers/vehicle.controller.js';
import type { VehicleRouterDependencies } from '../interfaces/vehicles.interface.js';
import {
  createVehicleBodySchema,
  updateVehicleBodySchema,
  vehicleParamsSchema,
} from '../validations/vehicle.validation.js';

/**
 * Flat Express router for the signed-in driver's vehicles. Only driver-app accounts may enter,
 * and querying another driver's vehicle answers 404.
 */
export function createVehicleRouter({ vehicles, authenticate }: VehicleRouterDependencies): Router {
  const router = Router();
  const controller = createVehicleController({ vehicles });
  const driversOnly = requireUserRole('driver');

  router.get('/driver/vehicle-types', authenticate, driversOnly, controller.listVehicleTypes);
  router.get('/driver/vehicles', authenticate, driversOnly, controller.listVehicles);

  router.post(
    '/driver/vehicles',
    authenticate,
    driversOnly,
    validate({ body: createVehicleBodySchema() }),
    controller.createVehicle,
  );

  router.get(
    '/driver/vehicles/:vehicleId',
    authenticate,
    driversOnly,
    validate({ params: vehicleParamsSchema }),
    controller.getVehicle,
  );

  router.put(
    '/driver/vehicles/:vehicleId',
    authenticate,
    driversOnly,
    validate({ params: vehicleParamsSchema, body: updateVehicleBodySchema() }),
    controller.updateVehicle,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertVehicleDependencies(): VehicleRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert vehicle dependencies cannot handle requests');
  };
  return {
    vehicles: {
      listTypes: unavailable,
      create: unavailable,
      list: unavailable,
      get: unavailable,
      update: unavailable,
      requireOwned: unavailable,
      getForRide: unavailable,
      transitionStatus: unavailable,
      listForReview: unavailable,
      getForReview: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert vehicle dependencies cannot handle requests'));
    },
  };
}
