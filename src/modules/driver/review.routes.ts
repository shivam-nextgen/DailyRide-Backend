import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { actorContext } from '../../middlewares/actor-context.js';
import { requirePermission } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { KycStatus, VehicleStatus } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { pageQuerySchema, type PageQuery } from '../../utils/pagination.js';
import { successBody } from '../../utils/response.js';
import type { Permission } from '../admin/permissions.js';
import { rejectBodySchema, type RejectBody } from './review-reasons.js';
import type { ReviewService } from './review.service.js';

export interface DriverReviewRouterDependencies {
  review: ReviewService;
  /** Admin authentication. Sets `req.auth` to the admin and their permissions. */
  authenticateAdmin: RequestHandler;
}

const listQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({ status: KycStatus.schema.default('pending') }),
);
const driverParamsSchema = z.object({ userId: idSchema<'User'>() });
const documentParamsSchema = z.object({ documentId: idSchema<'DriverDocument'>() });
const vehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });
const vehicleListQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({ status: VehicleStatus.schema.default('pending') }),
);
const approveVehicleBodySchema = z
  .object({
    passenger_seats: z
      .number()
      .int('Seats must be a whole number')
      .min(1, 'At least one passenger seat'),
  })
  .strict();

type ListQuery = PageQuery & { status: z.output<typeof KycStatus.schema> };
type VehicleListQuery = PageQuery & { status: z.output<typeof VehicleStatus.schema> };

/**
 * Admin review of drivers. Each route is guarded in the same order: sign-in, the audit actor, then the permission.
 * Reading needs `drivers.read`. Deciding (approve or reject) needs `drivers.review`. Routes only wire middleware
 * and call the service.
 */
export function createDriverReviewRouter({
  review,
  authenticateAdmin,
}: DriverReviewRouterDependencies): Router {
  const router = Router();
  const guard = (...permissions: Permission[]): RequestHandler[] => [
    authenticateAdmin,
    actorContext,
    requirePermission(...permissions),
  ];

  router.get(
    '/admin/drivers',
    ...guard('drivers.read'),
    validate({ query: listQuerySchema }),
    async (req, res) => {
      const { status, page, limit } = req.query as unknown as ListQuery;
      res
        .status(200)
        .json(successBody(await review.listDrivers({ status, page: { page, limit } }), 'OK'));
    },
  );

  router.get(
    '/admin/drivers/:userId',
    ...guard('drivers.read'),
    validate({ params: driverParamsSchema }),
    async (req, res) => {
      res
        .status(200)
        .json(successBody(await review.getDriver(req.params['userId'] as string), 'OK'));
    },
  );

  router.post(
    '/admin/drivers/:userId/approve',
    ...guard('drivers.review'),
    validate({ params: driverParamsSchema }),
    async (req, res) => {
      const result = await review.approveDriver(req.params['userId'] as string);
      res.status(200).json(successBody(result, 'Driver approved'));
    },
  );

  router.post(
    '/admin/drivers/:userId/reject',
    ...guard('drivers.review'),
    validate({ params: driverParamsSchema, body: rejectBodySchema }),
    async (req, res) => {
      const body = req.body as RejectBody;
      const result = await review.rejectDriver(req.params['userId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Driver rejected'));
    },
  );

  router.post(
    '/admin/driver-documents/:documentId/approve',
    ...guard('drivers.review'),
    validate({ params: documentParamsSchema }),
    async (req, res) => {
      const result = await review.approveDocument(req.params['documentId'] as string);
      res.status(200).json(successBody(result, 'Document approved'));
    },
  );

  router.post(
    '/admin/driver-documents/:documentId/reject',
    ...guard('drivers.review'),
    validate({ params: documentParamsSchema, body: rejectBodySchema }),
    async (req, res) => {
      const body = req.body as RejectBody;
      const result = await review.rejectDocument(req.params['documentId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Document rejected'));
    },
  );

  // Vehicles: looking and deciding both need vehicles.review.
  router.get(
    '/admin/vehicles',
    ...guard('vehicles.review'),
    validate({ query: vehicleListQuerySchema }),
    async (req, res) => {
      const { status, page, limit } = req.query as unknown as VehicleListQuery;
      res
        .status(200)
        .json(successBody(await review.listVehicles({ status, page: { page, limit } }), 'OK'));
    },
  );

  router.get(
    '/admin/vehicles/:vehicleId',
    ...guard('vehicles.review'),
    validate({ params: vehicleParamsSchema }),
    async (req, res) => {
      res
        .status(200)
        .json(successBody(await review.getVehicle(req.params['vehicleId'] as string), 'OK'));
    },
  );

  router.post(
    '/admin/vehicles/:vehicleId/approve',
    ...guard('vehicles.review'),
    validate({ params: vehicleParamsSchema, body: approveVehicleBodySchema }),
    async (req, res) => {
      const { passenger_seats: seats } = req.body as z.output<typeof approveVehicleBodySchema>;
      const result = await review.approveVehicle(req.params['vehicleId'] as string, seats);
      res.status(200).json(successBody(result, 'Vehicle approved'));
    },
  );

  router.post(
    '/admin/vehicles/:vehicleId/reject',
    ...guard('vehicles.review'),
    validate({ params: vehicleParamsSchema, body: rejectBodySchema }),
    async (req, res) => {
      const body = req.body as RejectBody;
      const result = await review.rejectVehicle(req.params['vehicleId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Vehicle rejected'));
    },
  );

  router.post(
    '/admin/vehicle-documents/:documentId/approve',
    ...guard('vehicles.review'),
    validate({ params: documentParamsSchema }),
    async (req, res) => {
      const result = await review.approveVehicleDocument(req.params['documentId'] as string);
      res.status(200).json(successBody(result, 'Document approved'));
    },
  );

  router.post(
    '/admin/vehicle-documents/:documentId/reject',
    ...guard('vehicles.review'),
    validate({ params: documentParamsSchema, body: rejectBodySchema }),
    async (req, res) => {
      const body = req.body as RejectBody;
      const result = await review.rejectVehicleDocument(req.params['documentId'] as string, {
        code: body.reason_code,
        note: body.note,
      });
      res.status(200).json(successBody(result, 'Document rejected'));
    },
  );

  return router;
}

/** Dependencies for listing the routes (documentation checks) without a database. Never serves requests. */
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
      listVehicles: unavailable,
      getVehicle: unavailable,
      approveVehicleDocument: unavailable,
      rejectVehicleDocument: unavailable,
      approveVehicle: unavailable,
      rejectVehicle: unavailable,
    },
    authenticateAdmin: (_req, _res, next) => {
      next(new Error('Inert review dependencies cannot handle requests'));
    },
  };
}
