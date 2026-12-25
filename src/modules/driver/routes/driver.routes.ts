import { Router } from 'express';
import { requireUserRole, validate } from '@/middlewares/index.js';
import { createDriverController } from '../controllers/driver.controller.js';
import type { DriverRouterDependencies } from '../interfaces/driver.interface.js';
import { registerDriverBodySchema } from '../validations/driver.validation.js';

/**
 * Flat Express router for driver profile registration, KYC status, and onboarding summary.
 * Only driver-app accounts may enter; all endpoints act strictly on the authenticated user.
 */
export function createDriverRouter({
  driver,
  onboarding,
  authenticate,
}: DriverRouterDependencies): Router {
  const router = Router();
  const controller = createDriverController({ driver, ...(onboarding ? { onboarding } : {}) });
  const driversOnly = requireUserRole('driver');

  router.post(
    '/driver/register',
    authenticate,
    driversOnly,
    validate({ body: registerDriverBodySchema }),
    controller.registerDriver,
  );

  router.get(
    '/driver/verification-status',
    authenticate,
    driversOnly,
    controller.getVerificationStatus,
  );
  router.get(
    '/driver/onboarding/summary',
    authenticate,
    driversOnly,
    controller.getOnboardingSummary,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertDriverDependencies(): DriverRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert driver dependencies cannot handle requests');
  };
  return {
    driver: {
      register: unavailable,
      getProfile: unavailable,
      getVerificationStatus: unavailable,
      transitionKycStatus: unavailable,
    },
    onboarding: {
      getSummary: unavailable,
    },
    authenticate: (_req, _res, next) => {
      next(new Error('Inert driver dependencies cannot handle requests'));
    },
  };
}
