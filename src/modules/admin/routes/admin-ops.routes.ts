import { Router, type RequestHandler } from 'express';
import { actorContext } from '@/middlewares/actor-context.js';
import { requirePermission } from '@/middlewares/authorize.js';
import { validate, validateParams, validateQuery } from '@/middlewares/validate.js';
import type { Permission } from '@/types/permissions.js';
import { createAdminOpsController } from '../controllers/admin-ops.controller.js';
import type { AdminOpsService } from '../interfaces/admin-ops.interface.js';
import {
  bookingParamsSchema,
  listAuditLogsQuerySchema,
  listBookingsQuerySchema,
  listRidesQuerySchema,
  moderateReviewBodySchema,
  reviewParamsSchema,
  rideParamsSchema,
  ticketParamsSchema,
} from '../validations/admin-ops.validation.js';

export interface AdminOpsRouterDependencies {
  ops: AdminOpsService;
  authenticateAdmin: RequestHandler;
}

/**
 * Operational admin lookup & moderation routes. Complements driver/vehicle review,
 * support queue/actions, and SOS operations.
 */
export function createAdminOpsRouter({
  ops,
  authenticateAdmin,
}: AdminOpsRouterDependencies): Router {
  const router = Router();
  const controller = createAdminOpsController(ops);
  const guard = (permission: Permission): RequestHandler[] => [
    authenticateAdmin,
    actorContext,
    requirePermission(permission),
  ];

  router.get(
    '/admin/rides',
    ...guard('rides.read'),
    validateQuery(listRidesQuerySchema),
    controller.listRides,
  );
  router.get(
    '/admin/rides/:rideId',
    ...guard('rides.read'),
    validateParams(rideParamsSchema),
    controller.getRide,
  );
  router.get(
    '/admin/bookings',
    ...guard('bookings.read'),
    validateQuery(listBookingsQuerySchema),
    controller.listBookings,
  );
  router.get(
    '/admin/bookings/:bookingId',
    ...guard('bookings.read'),
    validateParams(bookingParamsSchema),
    controller.getBooking,
  );
  router.put(
    '/admin/reviews/:reviewId/moderate',
    ...guard('reviews.moderate'),
    validate({ params: reviewParamsSchema, body: moderateReviewBodySchema }),
    controller.moderateReview,
  );
  router.get(
    '/admin/support/tickets/:ticketId',
    ...guard('support.read'),
    validateParams(ticketParamsSchema),
    controller.getSupportTicket,
  );
  router.get(
    '/admin/dashboard/summary',
    ...guard('dashboard.view'),
    controller.getDashboardSummary,
  );
  router.get(
    '/admin/audit-logs',
    ...guard('audit.read'),
    validateQuery(listAuditLogsQuerySchema),
    controller.listAuditLogs,
  );

  return router;
}

/** Dependencies for listing routes (OpenAPI coverage checks) without a database. */
export function inertAdminOpsDependencies(): AdminOpsRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert admin ops dependencies cannot handle requests');
  };
  return {
    ops: {
      getDashboardSummary: unavailable,
      listRides: unavailable,
      getRide: unavailable,
      listBookings: unavailable,
      getBooking: unavailable,
      listAuditLogs: unavailable,
      moderateReview: unavailable,
      getSupportTicket: unavailable,
    },
    authenticateAdmin: (_req, _res, next) => {
      next(new Error('Inert admin ops dependencies cannot handle requests'));
    },
  };
}
