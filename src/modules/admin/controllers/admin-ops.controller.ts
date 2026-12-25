import type { RequestHandler } from 'express';
import { AppError } from '@/errors/app-error.js';
import { getAuthenticatedAdminId } from '@/middlewares/request-auth.js';
import { successBody } from '@/utils/response.js';
import type { AdminOpsService } from '../interfaces/admin-ops.interface.js';
import type {
  BookingParams,
  ListAuditLogsQuery,
  ListBookingsQuery,
  ListRidesQuery,
  ModerateReviewBody,
  ReviewParams,
  RideParams,
  TicketParams,
} from '../validations/admin-ops.validation.js';

export interface AdminOpsController {
  listRides: RequestHandler;
  getRide: RequestHandler;
  listBookings: RequestHandler;
  getBooking: RequestHandler;
  moderateReview: RequestHandler;
  getSupportTicket: RequestHandler;
  getDashboardSummary: RequestHandler;
  listAuditLogs: RequestHandler;
}

/** Creates HTTP controller handlers for operational admin endpoints. */
export function createAdminOpsController(ops: AdminOpsService): AdminOpsController {
  return {
    async listRides(req, res) {
      const q = req.query as unknown as ListRidesQuery;
      const result = await ops.listRides({
        page: q.page,
        limit: q.limit,
        ...(q.status ? { status: q.status } : {}),
        ...(q.city_id ? { cityId: q.city_id } : {}),
        ...(q.driver_id ? { driverId: q.driver_id } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async getRide(req, res) {
      const { rideId } = req.params as RideParams;
      const ride = await ops.getRide(rideId);
      res.status(200).json(successBody(ride, 'OK'));
    },

    async listBookings(req, res) {
      const q = req.query as unknown as ListBookingsQuery;
      const result = await ops.listBookings({
        page: q.page,
        limit: q.limit,
        ...(q.status ? { status: q.status } : {}),
        ...(q.ride_id ? { rideId: q.ride_id } : {}),
        ...(q.passenger_id ? { passengerId: q.passenger_id } : {}),
        ...(q.driver_id ? { driverId: q.driver_id } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async getBooking(req, res) {
      const { bookingId } = req.params as BookingParams;
      const booking = await ops.getBooking(bookingId);
      res.status(200).json(successBody(booking, 'OK'));
    },

    async moderateReview(req, res) {
      const { reviewId } = req.params as ReviewParams;
      const body = req.body as ModerateReviewBody;
      const review = await ops.moderateReview({
        reviewId,
        decision: body.decision,
        adminId: getAuthenticatedAdminId(req),
        ...(body.reason ? { reason: body.reason } : {}),
      });
      res.status(200).json(successBody(review, 'Review moderated'));
    },

    async getSupportTicket(req, res) {
      const { ticketId } = req.params as TicketParams;
      const ticket = await ops.getSupportTicket(ticketId);
      res.status(200).json(successBody(ticket, 'OK'));
    },

    async getDashboardSummary(req, res) {
      if (req.auth?.kind !== 'admin') {
        throw new AppError('UNAUTHORIZED', 'Admin authentication required');
      }
      const data = await ops.getDashboardSummary(req.auth.permissions);
      res.status(200).json(successBody(data, 'OK'));
    },

    async listAuditLogs(req, res) {
      const q = req.query as unknown as ListAuditLogsQuery;
      const data = await ops.listAuditLogs({
        entity: q.entity,
        entityId: q.entity_id,
        action: q.action,
        actorId: q.actor_id,
        actorType: q.actor_type,
        page: q.page,
        limit: q.limit,
      });
      res.status(200).json(successBody(data, 'OK'));
    },
  };
}
