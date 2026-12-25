import { Router, type RequestHandler } from 'express';
import { actorContext, requirePermission, validate } from '@/middlewares/index.js';
import type { Permission } from '@/types/permissions.js';
import { createDriverReviewController } from '../controllers/review.controller.js';
import type { DriverReviewRouterDependencies } from '../interfaces/driver.interface.js';
import {
  approveVehicleBodySchema,
  listReviewDriversQuerySchema,
  listReviewVehiclesQuerySchema,
  rejectBodySchema,
  reviewDocumentParamsSchema,
  reviewDriverParamsSchema,
  reviewVehicleParamsSchema,
  suspendReviewBodySchema,
} from '../validations/review.validation.js';

/**
 * Flat Express router for admin driver KYC and vehicle review queues and decisions.
 * Every endpoint checks admin auth, binds audit `actorContext`, and requires the target permission.
 */
export function createDriverReviewRouter({
  review,
  authenticateAdmin,
}: DriverReviewRouterDependencies): Router {
  const router = Router();
  const controller = createDriverReviewController({ review });
  const guard = (...permissions: Permission[]): RequestHandler[] => [
    authenticateAdmin,
    actorContext,
    requirePermission(...permissions),
  ];

  router.get(
    '/admin/drivers',
    ...guard('drivers.read'),
    validate({ query: listReviewDriversQuerySchema }),
    controller.listDrivers,
  );
  router.get(
    '/admin/drivers/:userId',
    ...guard('drivers.read'),
    validate({ params: reviewDriverParamsSchema }),
    controller.getDriver,
  );
  router.post(
    '/admin/drivers/:userId/approve',
    ...guard('drivers.review'),
    validate({ params: reviewDriverParamsSchema }),
    controller.approveDriver,
  );
  router.post(
    '/admin/drivers/:userId/reject',
    ...guard('drivers.review'),
    validate({ params: reviewDriverParamsSchema, body: rejectBodySchema }),
    controller.rejectDriver,
  );
  router.post(
    '/admin/drivers/:userId/suspend',
    ...guard('drivers.manage'),
    validate({ params: reviewDriverParamsSchema, body: suspendReviewBodySchema }),
    controller.suspendDriver,
  );
  router.post(
    '/admin/drivers/:userId/reactivate',
    ...guard('drivers.manage'),
    validate({ params: reviewDriverParamsSchema }),
    controller.reactivateDriver,
  );
  router.post(
    '/admin/driver-documents/:documentId/approve',
    ...guard('drivers.review'),
    validate({ params: reviewDocumentParamsSchema }),
    controller.approveDocument,
  );
  router.post(
    '/admin/driver-documents/:documentId/reject',
    ...guard('drivers.review'),
    validate({ params: reviewDocumentParamsSchema, body: rejectBodySchema }),
    controller.rejectDocument,
  );

  router.get(
    '/admin/vehicles',
    ...guard('vehicles.review'),
    validate({ query: listReviewVehiclesQuerySchema }),
    controller.listVehicles,
  );
  router.get(
    '/admin/vehicles/:vehicleId',
    ...guard('vehicles.review'),
    validate({ params: reviewVehicleParamsSchema }),
    controller.getVehicle,
  );
  router.post(
    '/admin/vehicles/:vehicleId/approve',
    ...guard('vehicles.review'),
    validate({ params: reviewVehicleParamsSchema, body: approveVehicleBodySchema }),
    controller.approveVehicle,
  );
  router.post(
    '/admin/vehicles/:vehicleId/reject',
    ...guard('vehicles.review'),
    validate({ params: reviewVehicleParamsSchema, body: rejectBodySchema }),
    controller.rejectVehicle,
  );
  router.post(
    '/admin/vehicles/:vehicleId/suspend',
    ...guard('drivers.manage'),
    validate({ params: reviewVehicleParamsSchema, body: suspendReviewBodySchema }),
    controller.suspendVehicle,
  );
  router.post(
    '/admin/vehicles/:vehicleId/reactivate',
    ...guard('drivers.manage'),
    validate({ params: reviewVehicleParamsSchema }),
    controller.reactivateVehicle,
  );
  router.post(
    '/admin/vehicle-documents/:documentId/approve',
    ...guard('vehicles.review'),
    validate({ params: reviewDocumentParamsSchema }),
    controller.approveVehicleDocument,
  );
  router.post(
    '/admin/vehicle-documents/:documentId/reject',
    ...guard('vehicles.review'),
    validate({ params: reviewDocumentParamsSchema, body: rejectBodySchema }),
    controller.rejectVehicleDocument,
  );

  return router;
}

/** Dependencies for listing routes during OpenAPI coverage checks without a database. */
export function inertDriverReviewDependencies(): DriverReviewRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert review dependencies cannot handle requests');
  };
  return {
    review: {
      listDrivers: unavailable,
      getDriver: unavailable,
      approveDocument: unavailable,
      rejectDocument: unavailable,
      approveDriver: unavailable,
      rejectDriver: unavailable,
      suspendDriver: unavailable,
      reactivateDriver: unavailable,
      listVehicles: unavailable,
      getVehicle: unavailable,
      approveVehicleDocument: unavailable,
      rejectVehicleDocument: unavailable,
      approveVehicle: unavailable,
      rejectVehicle: unavailable,
      suspendVehicle: unavailable,
      reactivateVehicle: unavailable,
    },
    authenticateAdmin: (_req, _res, next) => {
      next(new Error('Inert review dependencies cannot handle requests'));
    },
  };
}
