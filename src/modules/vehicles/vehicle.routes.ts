import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { VehicleService } from './vehicle.service.js';
import {
  createVehicleBodySchema,
  updateVehicleBodySchema,
  vehicleParamsSchema,
  type CreateVehicleBody,
  type UpdateVehicleBody,
} from './vehicle.validation.js';

export interface VehicleRouterDependencies {
  vehicles: VehicleService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}

function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/**
 * The signed-in driver's vehicles. Only driver-app accounts get in, and only to their own vehicles: a vehicle of
 * another driver answers 404, exactly like one that does not exist. Documents of a vehicle are uploaded through the
 * document routes (`POST /driver/vehicles/:vehicleId/documents`).
 */
export function createVehicleRouter({ vehicles, authenticate }: VehicleRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');

  router.get('/driver/vehicle-types', authenticate, driversOnly, async (req, res) => {
    res.status(200).json(successBody(await vehicles.listTypes(currentUserId(req.auth)), 'OK'));
  });

  router.get('/driver/vehicles', authenticate, driversOnly, async (req, res) => {
    res.status(200).json(successBody(await vehicles.list(currentUserId(req.auth)), 'OK'));
  });

  router.post(
    '/driver/vehicles',
    authenticate,
    driversOnly,
    validate({ body: createVehicleBodySchema() }),
    async (req, res) => {
      const vehicle = await vehicles.create(currentUserId(req.auth), req.body as CreateVehicleBody);
      res.status(201).json(successBody(vehicle, 'Vehicle added'));
    },
  );

  router.get(
    '/driver/vehicles/:vehicleId',
    authenticate,
    driversOnly,
    validate({ params: vehicleParamsSchema }),
    async (req, res) => {
      const vehicle = await vehicles.get(
        currentUserId(req.auth),
        req.params['vehicleId'] as string,
      );
      res.status(200).json(successBody(vehicle, 'OK'));
    },
  );

  router.put(
    '/driver/vehicles/:vehicleId',
    authenticate,
    driversOnly,
    validate({ params: vehicleParamsSchema, body: updateVehicleBodySchema() }),
    async (req, res) => {
      const vehicle = await vehicles.update(
        currentUserId(req.auth),
        req.params['vehicleId'] as string,
        req.body as UpdateVehicleBody,
      );
      res.status(200).json(successBody(vehicle, 'Vehicle updated'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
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
