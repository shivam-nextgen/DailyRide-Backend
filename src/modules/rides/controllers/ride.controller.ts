import type { RequestHandler } from 'express';
import { getAuthenticatedUserId } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { RideRouterDependencies } from '../interfaces/rides.interface.js';
import type { CreateRecurringRideBody } from '../validations/recurring-ride.validation.js';
import type {
  CancelRideBody,
  CreateRideBody,
  ListDriverRidesQuery,
  SearchRidesBody,
  UpdateRideBody,
} from '../validations/ride.validation.js';

/** HTTP controller adapters for passenger ride search and driver ride lifecycle endpoints. */
export interface RideController {
  searchRides: RequestHandler;
  createRecurringTemplate: RequestHandler;
  createRide: RequestHandler;
  listDriverRides: RequestHandler;
  getDriverRide: RequestHandler;
  updateDriverRide: RequestHandler;
  cancelDriverRide: RequestHandler;
  pauseDriverRide: RequestHandler;
  resumeDriverRide: RequestHandler;
  startDriverRide: RequestHandler;
  completeDriverRide: RequestHandler;
}

/** Creates the HTTP controller adapter delegating ride requests to ride domain services. */
export function createRideController({
  rides,
  recurringRides,
  search,
}: Pick<RideRouterDependencies, 'rides' | 'recurringRides' | 'search'>): RideController {
  return {
    async searchRides(req, res) {
      const body = req.body as SearchRidesBody;
      const result = await search.search({
        passengerId: getAuthenticatedUserId(req),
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

    async createRecurringTemplate(req, res) {
      const template = await recurringRides.createTemplate(
        getAuthenticatedUserId(req),
        req.body as CreateRecurringRideBody,
      );
      res.status(201).json(successBody(template, 'Recurring ride created'));
    },

    async createRide(req, res) {
      const ride = await rides.create(getAuthenticatedUserId(req), req.body as CreateRideBody);
      res.status(201).json(successBody(ride, 'Ride published'));
    },

    async listDriverRides(req, res) {
      const { status, page, limit } = req.query as unknown as ListDriverRidesQuery;
      const result = await rides.listMine(getAuthenticatedUserId(req), {
        status,
        page: { page, limit },
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async getDriverRide(req, res) {
      const ride = await rides.getMine(getAuthenticatedUserId(req), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'OK'));
    },

    async updateDriverRide(req, res) {
      const ride = await rides.update(
        getAuthenticatedUserId(req),
        req.params['rideId'] as string,
        req.body as UpdateRideBody,
      );
      res.status(200).json(successBody(ride, 'Ride updated'));
    },

    async cancelDriverRide(req, res) {
      const { reason } = req.body as CancelRideBody;
      const ride = await rides.cancel(
        getAuthenticatedUserId(req),
        req.params['rideId'] as string,
        reason,
      );
      res.status(200).json(successBody(ride, 'Ride cancelled'));
    },

    async pauseDriverRide(req, res) {
      const ride = await rides.pause(getAuthenticatedUserId(req), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride paused'));
    },

    async resumeDriverRide(req, res) {
      const ride = await rides.resume(getAuthenticatedUserId(req), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride resumed'));
    },

    async startDriverRide(req, res) {
      const ride = await rides.start(getAuthenticatedUserId(req), req.params['rideId'] as string);
      res.status(200).json(successBody(ride, 'Ride started'));
    },

    async completeDriverRide(req, res) {
      const ride = await rides.complete(
        getAuthenticatedUserId(req),
        req.params['rideId'] as string,
      );
      res.status(200).json(successBody(ride, 'Ride completed'));
    },
  };
}
