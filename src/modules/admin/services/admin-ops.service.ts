import { Types } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import type { ReviewService } from '@/modules/reviews/index.js';
import type { SupportTicketService } from '@/modules/support/support-ticket.service.js';
import { isObjectIdString } from '@/types/ids.js';
import {
  sanitizeAdminAuditLog,
  sanitizeAdminBooking,
  sanitizeAdminRide,
} from '../helpers/admin-ops-sanitizer.helper.js';
import type { AdminOpsRepository, AdminOpsService } from '../interfaces/admin-ops.interface.js';
import { createAdminOpsRepository } from '../repositories/admin-ops.repository.js';
import {
  DEFAULT_ADMIN_OPS_LIMIT,
  MAX_ADMIN_OPS_LIMIT,
} from '../validations/admin-ops.validation.js';

function normalizePagination(pageInput?: number, limitInput?: number) {
  const page = Math.max(1, Math.trunc(pageInput ?? 1));
  const limit = Math.min(
    MAX_ADMIN_OPS_LIMIT,
    Math.max(1, Math.trunc(limitInput ?? DEFAULT_ADMIN_OPS_LIMIT)),
  );
  return { page, limit, skip: (page - 1) * limit };
}

/** Creates the operational admin service backed by `AdminOpsRepository`. */
export function createDefaultAdminOpsService(deps: {
  reviews: Pick<ReviewService, 'moderateReview'>;
  support: Pick<SupportTicketService, 'getAdminTicket'>;
  repository?: AdminOpsRepository;
}): AdminOpsService {
  const repository = deps.repository ?? createAdminOpsRepository();

  return {
    async getDashboardSummary(permissions) {
      const [drivers, vehicles, config, rides, support, sos, bookings] = await Promise.all([
        permissions.has('drivers.read') ? repository.countDriverStatuses() : Promise.resolve(null),
        permissions.has('vehicles.review')
          ? repository.countVehicleStatuses()
          : Promise.resolve(null),
        permissions.has('masterdata.manage')
          ? repository.countActiveConfigTypes()
          : Promise.resolve(null),
        permissions.has('rides.read') ? repository.countRideStatuses() : Promise.resolve(null),
        permissions.has('support.read')
          ? repository.countOpenSupportTickets()
          : Promise.resolve(null),
        permissions.has('sos.read') ? repository.countActiveSosAlerts() : Promise.resolve(null),
        permissions.has('bookings.read')
          ? repository.countSettlementExceptions()
          : Promise.resolve(null),
      ]);

      return {
        drivers,
        vehicles,
        config,
        rides,
        support,
        sos,
        bookings,
        generatedAt: new Date().toISOString(),
      };
    },

    async listRides(query) {
      const { page, limit, skip } = normalizePagination(query.page, query.limit);
      const filter: Record<string, unknown> = {};
      if (query.status) filter['status'] = query.status;
      if (query.cityId && isObjectIdString(query.cityId)) {
        filter['cityId'] = new Types.ObjectId(query.cityId);
      }
      if (query.driverId && isObjectIdString(query.driverId)) {
        filter['driverId'] = new Types.ObjectId(query.driverId);
      }
      const { items, total } = await repository.listRides(filter, skip, limit);
      return {
        items: items.map(sanitizeAdminRide),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getRide(rideId) {
      const doc = await repository.findRideById(rideId);
      if (!doc) throw new AppError('RIDE_NOT_FOUND', 'Ride not found');
      return sanitizeAdminRide(doc);
    },

    async listBookings(query) {
      const { page, limit, skip } = normalizePagination(query.page, query.limit);
      const filter: Record<string, unknown> = {};
      if (query.status) filter['status'] = query.status;
      if (query.rideId && isObjectIdString(query.rideId)) {
        filter['rideId'] = new Types.ObjectId(query.rideId);
      }
      if (query.passengerId && isObjectIdString(query.passengerId)) {
        filter['passengerId'] = new Types.ObjectId(query.passengerId);
      }
      if (query.driverId && isObjectIdString(query.driverId)) {
        filter['driverId'] = new Types.ObjectId(query.driverId);
      }
      const { items, total } = await repository.listBookings(filter, skip, limit);
      return {
        items: items.map(sanitizeAdminBooking),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getBooking(bookingId) {
      const doc = await repository.findBookingById(bookingId);
      if (!doc) throw new AppError('NOT_FOUND', 'Booking not found');
      return sanitizeAdminBooking(doc);
    },

    async listAuditLogs(query) {
      const { page, limit, skip } = normalizePagination(query.page, query.limit);
      const filter: Record<string, unknown> = {};
      if (query.entity) filter['entity'] = query.entity;
      if (query.entityId) filter['entityId'] = query.entityId;
      if (query.action) filter['action'] = query.action;
      if (query.actorId) filter['actorId'] = query.actorId;
      if (query.actorType) filter['actorType'] = query.actorType;

      const { items, total } = await repository.listAuditLogs(filter, skip, limit);
      return {
        items: items.map(sanitizeAdminAuditLog),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    moderateReview: (input) => deps.reviews.moderateReview(input),
    getSupportTicket: (ticketId) => deps.support.getAdminTicket(ticketId),
  };
}
