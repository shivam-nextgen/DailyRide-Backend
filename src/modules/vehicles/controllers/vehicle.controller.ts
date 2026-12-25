import type { RequestHandler } from 'express';
import { getAuthenticatedUserId } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { VehicleRouterDependencies } from '../interfaces/vehicles.interface.js';
import type { CreateVehicleBody, UpdateVehicleBody } from '../validations/vehicle.validation.js';

/** HTTP controller adapters for driver vehicle registration, listing, and updates. */
export interface VehicleController {
  listVehicleTypes: RequestHandler;
  listVehicles: RequestHandler;
  createVehicle: RequestHandler;
  getVehicle: RequestHandler;
  updateVehicle: RequestHandler;
}

/** Creates the HTTP controller adapter delegating driver vehicle requests to `VehicleService`. */
export function createVehicleController({
  vehicles,
}: Pick<VehicleRouterDependencies, 'vehicles'>): VehicleController {
  return {
    async listVehicleTypes(req, res) {
      res
        .status(200)
        .json(successBody(await vehicles.listTypes(getAuthenticatedUserId(req)), 'OK'));
    },

    async listVehicles(req, res) {
      res.status(200).json(successBody(await vehicles.list(getAuthenticatedUserId(req)), 'OK'));
    },

    async createVehicle(req, res) {
      const vehicle = await vehicles.create(
        getAuthenticatedUserId(req),
        req.body as CreateVehicleBody,
      );
      res.status(201).json(successBody(vehicle, 'Vehicle added'));
    },

    async getVehicle(req, res) {
      const vehicle = await vehicles.get(
        getAuthenticatedUserId(req),
        req.params['vehicleId'] as string,
      );
      res.status(200).json(successBody(vehicle, 'OK'));
    },

    async updateVehicle(req, res) {
      const vehicle = await vehicles.update(
        getAuthenticatedUserId(req),
        req.params['vehicleId'] as string,
        req.body as UpdateVehicleBody,
      );
      res.status(200).json(successBody(vehicle, 'Vehicle updated'));
    },
  };
}
