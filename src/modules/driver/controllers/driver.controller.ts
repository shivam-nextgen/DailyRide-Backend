import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedUserId } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { DriverRouterDependencies } from '../interfaces/driver.interface.js';

/** HTTP controller adapters for driver profile registration and KYC status queries. */
export interface DriverController {
  registerDriver: RequestHandler;
  getVerificationStatus: RequestHandler;
  getOnboardingSummary: RequestHandler;
}

/** Creates the HTTP controller adapter delegating driver registration and onboarding queries. */
export function createDriverController({
  driver,
  onboarding,
}: Pick<DriverRouterDependencies, 'driver' | 'onboarding'>): DriverController {
  return {
    async registerDriver(req, res) {
      const { profile, created } = await driver.register(getAuthenticatedUserId(req));
      res
        .status(created ? 201 : 200)
        .json(successBody(profile, created ? 'Driver profile created' : 'OK'));
    },

    async getVerificationStatus(req, res) {
      res
        .status(200)
        .json(successBody(await driver.getVerificationStatus(getAuthenticatedUserId(req)), 'OK'));
    },

    async getOnboardingSummary(req, res) {
      if (!onboarding) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Onboarding summary is not configured.');
      }
      res
        .status(200)
        .json(successBody(await onboarding.getSummary(getAuthenticatedUserId(req)), 'OK'));
    },
  };
}
