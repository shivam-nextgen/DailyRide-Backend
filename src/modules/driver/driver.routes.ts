import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { DriverService } from './driver.service.js';
import type { OnboardingSummaryService } from './onboarding-summary.service.js';

export interface DriverRouterDependencies {
  driver: DriverService;
  onboarding?: OnboardingSummaryService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}

/** Registering takes no input. A body, if one is sent, must be empty, so nothing can be smuggled in. */
const registerBodySchema = z.object({}).strict().optional();

/** The signed-in driver's id. `authenticate` and `requireUserRole` run first, so a miss is a wiring mistake: fail closed. */
function currentUserId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth.userId;
}

/**
 * Driver endpoints. Only the driver app's accounts get through (`requireUserRole('driver')`), and every call
 * is about the owner of the access token: there is no driver id in any path or body.
 */
export function createDriverRouter({
  driver,
  onboarding,
  authenticate,
}: DriverRouterDependencies): Router {
  const router = Router();
  const driversOnly = requireUserRole('driver');

  router.post(
    '/driver/register',
    authenticate,
    driversOnly,
    validate({ body: registerBodySchema }),
    async (req, res) => {
      const { profile, created } = await driver.register(currentUserId(req.auth));
      res
        .status(created ? 201 : 200)
        .json(successBody(profile, created ? 'Driver profile created' : 'OK'));
    },
  );

  router.get('/driver/verification-status', authenticate, driversOnly, async (req, res) => {
    res
      .status(200)
      .json(successBody(await driver.getVerificationStatus(currentUserId(req.auth)), 'OK'));
  });

  router.get('/driver/onboarding/summary', authenticate, driversOnly, async (req, res) => {
    if (!onboarding) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Onboarding summary is not configured.');
    }
    res.status(200).json(successBody(await onboarding.getSummary(currentUserId(req.auth)), 'OK'));
  });

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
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
