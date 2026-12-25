import { Router, type RequestHandler } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { actorContext } from '../../middlewares/actor-context.js';
import { requirePermission } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { BookingStatus, RideStatus } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { successBody } from '../../utils/response.js';
import { AuditLogModel, type AuditLog } from '../audit/audit.model.js';
import { redactForAudit } from '../audit/audit.service.js';
import { BookingModel, type BookingDocument } from '../bookings/booking.model.js';
import { DocumentTypeModel } from '../driver/document.model.js';
import { DriverProfileModel } from '../driver/driver.model.js';
import type { ReviewDto, ReviewService } from '../reviews/review.service.js';
import { RideModel, type RideDocument } from '../rides/ride.model.js';
import { SosAlertModel } from '../sos/sos.model.js';
import { SupportTicketModel } from '../support/support-ticket.model.js';
import type { SupportTicketDto, SupportTicketService } from '../support/support-ticket.service.js';
import { VehicleModel, VehicleTypeModel } from '../vehicles/vehicle.model.js';
import type { Permission } from './permissions.js';

export const MAX_ADMIN_OPS_LIMIT = 100;
export const DEFAULT_ADMIN_OPS_LIMIT = 20;

export interface AdminRideQuery {
  status?: RideStatus | undefined;
  cityId?: string | undefined;
  driverId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface AdminBookingQuery {
  status?: BookingStatus | undefined;
  rideId?: string | undefined;
  passengerId?: string | undefined;
  driverId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface AdminBookingView {
  id: string;
  bookingCode: string;
  rideId: string;
  driverId: string;
  passengerId: string;
  seats: number;
  status: string;
  paymentStatus: string;
  fareSnapshot: BookingDocument['fareSnapshot'];
  finalFareSnapshot: BookingDocument['finalFareSnapshot'] | null;
  aboveHoldPaise: number;
  cancellationFeePaise: number;
  refundPaise: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminRideView {
  id: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  cityCode: string;
  vehicleTypeCode: string;
  status: string;
  bookingMode: string;
  departureAt: string;
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminPaginated<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

/** Strips secrets like `rideOtpHash` before any booking leaves the operational admin layer. */
export function sanitizeAdminBooking(doc: BookingDocument): AdminBookingView {
  return {
    id: doc._id.toHexString(),
    bookingCode: doc.bookingCode,
    rideId: doc.rideId.toHexString(),
    driverId: doc.driverId.toHexString(),
    passengerId: doc.passengerId.toHexString(),
    seats: doc.seats,
    status: doc.status,
    paymentStatus: doc.paymentStatus,
    fareSnapshot: doc.fareSnapshot,
    finalFareSnapshot: doc.finalFareSnapshot ?? null,
    aboveHoldPaise: doc.aboveHoldPaise ?? 0,
    cancellationFeePaise: doc.cancellationFeePaise,
    refundPaise: doc.refundPaise,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export function sanitizeAdminRide(doc: RideDocument): AdminRideView {
  return {
    id: doc._id.toHexString(),
    driverId: doc.driverId.toHexString(),
    vehicleId: doc.vehicleId.toHexString(),
    cityId: doc.cityId.toHexString(),
    cityCode: doc.cityCode,
    vehicleTypeCode: doc.vehicleTypeCode,
    status: doc.status,
    bookingMode: doc.bookingMode,
    departureAt: doc.departureAt.toISOString(),
    totalPassengerSeats: doc.totalPassengerSeats,
    pricePerSeatFullRoutePaise: doc.pricePerSeatFullRoutePaise,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export interface AdminAuditLogQuery {
  entity?: string | undefined;
  entityId?: string | undefined;
  action?: string | undefined;
  actorId?: string | undefined;
  actorType?: 'admin' | 'user' | 'system' | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface AdminAuditLogView {
  id: string;
  actorType: 'admin' | 'user' | 'system';
  actorId: string;
  action: string;
  entity: string;
  entityId: string;
  oldValue: unknown;
  newValue: unknown;
  ip: string | null;
  requestId: string | null;
  createdAt: string;
}

export function sanitizeAdminAuditLog(doc: AuditLog & { _id: Types.ObjectId }): AdminAuditLogView {
  return {
    id: doc._id.toHexString(),
    actorType: doc.actorType,
    actorId: doc.actorId,
    action: doc.action,
    entity: doc.entity,
    entityId: doc.entityId,
    oldValue: doc.oldValue === undefined ? null : redactForAudit(doc.oldValue),
    newValue: doc.newValue === undefined ? null : redactForAudit(doc.newValue),
    ip: doc.ip ?? null,
    requestId: doc.requestId ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

export interface AdminDashboardSummary {
  drivers: { pending: number; approved: number; suspended: number } | null;
  vehicles: { pending: number; approved: number; suspended: number } | null;
  config: { activeDocumentTypes: number; activeVehicleTypes: number } | null;
  rides: { active: number; scheduled: number } | null;
  support: { open: number } | null;
  sos: { active: number } | null;
  bookings: { settlementExceptions: number } | null;
  generatedAt: string;
}

export interface AdminOpsService {
  getDashboardSummary(permissions: ReadonlySet<Permission>): Promise<AdminDashboardSummary>;
  listRides(query: AdminRideQuery): Promise<AdminPaginated<AdminRideView>>;
  getRide(rideId: string): Promise<AdminRideView>;
  listBookings(query: AdminBookingQuery): Promise<AdminPaginated<AdminBookingView>>;
  getBooking(bookingId: string): Promise<AdminBookingView>;
  listAuditLogs(query: AdminAuditLogQuery): Promise<AdminPaginated<AdminAuditLogView>>;
  moderateReview(input: {
    reviewId: string;
    decision: 'visible' | 'hidden';
    adminId: string;
    reason?: string | undefined;
  }): Promise<ReviewDto>;
  getSupportTicket(ticketId: string): Promise<SupportTicketDto>;
}

export function createDefaultAdminOpsService(deps: {
  reviews: Pick<ReviewService, 'moderateReview'>;
  support: Pick<SupportTicketService, 'getAdminTicket'>;
}): AdminOpsService {
  return {
    async getDashboardSummary(permissions) {
      const driversPromise = permissions.has('drivers.read')
        ? Promise.all([
            DriverProfileModel.countDocuments({ kycStatus: 'pending' }).exec(),
            DriverProfileModel.countDocuments({ kycStatus: 'approved' }).exec(),
            DriverProfileModel.countDocuments({ kycStatus: 'suspended' }).exec(),
          ]).then(([pending, approved, suspended]) => ({ pending, approved, suspended }))
        : Promise.resolve(null);

      const vehiclesPromise = permissions.has('vehicles.review')
        ? Promise.all([
            VehicleModel.countDocuments({ status: 'pending' }).exec(),
            VehicleModel.countDocuments({ status: 'approved' }).exec(),
            VehicleModel.countDocuments({ status: 'suspended' }).exec(),
          ]).then(([pending, approved, suspended]) => ({ pending, approved, suspended }))
        : Promise.resolve(null);

      const configPromise = permissions.has('masterdata.manage')
        ? Promise.all([
            DocumentTypeModel.countDocuments({ isActive: true }).exec(),
            VehicleTypeModel.countDocuments({ isActive: true }).exec(),
          ]).then(([activeDocumentTypes, activeVehicleTypes]) => ({
            activeDocumentTypes,
            activeVehicleTypes,
          }))
        : Promise.resolve(null);

      const ridesPromise = permissions.has('rides.read')
        ? Promise.all([
            RideModel.countDocuments({ status: 'started' }).exec(),
            RideModel.countDocuments({ status: 'scheduled' }).exec(),
          ]).then(([active, scheduled]) => ({ active, scheduled }))
        : Promise.resolve(null);

      const supportPromise = permissions.has('support.read')
        ? SupportTicketModel.countDocuments({
            status: { $in: ['open', 'assigned', 'in_progress', 'waiting_user'] },
          })
            .exec()
            .then((open) => ({ open }))
        : Promise.resolve(null);

      const sosPromise = permissions.has('sos.read')
        ? SosAlertModel.countDocuments({
            status: { $in: ['triggered', 'acknowledged', 'escalated'] },
          })
            .exec()
            .then((active) => ({ active }))
        : Promise.resolve(null);

      const bookingsPromise = permissions.has('bookings.read')
        ? BookingModel.countDocuments({
            $or: [{ paymentStatus: 'settlement_exception' }, { aboveHoldPaise: { $gt: 0 } }],
          })
            .exec()
            .then((settlementExceptions) => ({ settlementExceptions }))
        : Promise.resolve(null);

      const [drivers, vehicles, config, rides, support, sos, bookings] = await Promise.all([
        driversPromise,
        vehiclesPromise,
        configPromise,
        ridesPromise,
        supportPromise,
        sosPromise,
        bookingsPromise,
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
      const page = Math.max(1, Math.trunc(query.page ?? 1));
      const limit = Math.min(
        MAX_ADMIN_OPS_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? DEFAULT_ADMIN_OPS_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const filter: Record<string, unknown> = {};
      if (query.status) filter.status = query.status;
      if (query.cityId && Types.ObjectId.isValid(query.cityId)) {
        filter.cityId = new Types.ObjectId(query.cityId);
      }
      if (query.driverId && Types.ObjectId.isValid(query.driverId)) {
        filter.driverId = new Types.ObjectId(query.driverId);
      }
      const [items, total] = await Promise.all([
        RideModel.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<RideDocument[]>()
          .exec(),
        RideModel.countDocuments(filter).exec(),
      ]);
      return {
        items: items.map(sanitizeAdminRide),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getRide(rideId) {
      if (!Types.ObjectId.isValid(rideId)) {
        throw new AppError('RIDE_NOT_FOUND', 'Ride not found');
      }
      const doc = await RideModel.findById(rideId).lean<RideDocument>().exec();
      if (!doc) throw new AppError('RIDE_NOT_FOUND', 'Ride not found');
      return sanitizeAdminRide(doc);
    },

    async listBookings(query) {
      const page = Math.max(1, Math.trunc(query.page ?? 1));
      const limit = Math.min(
        MAX_ADMIN_OPS_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? DEFAULT_ADMIN_OPS_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const filter: Record<string, unknown> = {};
      if (query.status) filter.status = query.status;
      if (query.rideId && Types.ObjectId.isValid(query.rideId)) {
        filter.rideId = new Types.ObjectId(query.rideId);
      }
      if (query.passengerId && Types.ObjectId.isValid(query.passengerId)) {
        filter.passengerId = new Types.ObjectId(query.passengerId);
      }
      if (query.driverId && Types.ObjectId.isValid(query.driverId)) {
        filter.driverId = new Types.ObjectId(query.driverId);
      }
      const [items, total] = await Promise.all([
        BookingModel.find(filter)
          .select({ rideOtpHash: 0 })
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<BookingDocument[]>()
          .exec(),
        BookingModel.countDocuments(filter).exec(),
      ]);
      return {
        items: items.map(sanitizeAdminBooking),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getBooking(bookingId) {
      if (!Types.ObjectId.isValid(bookingId)) {
        throw new AppError('NOT_FOUND', 'Booking not found');
      }
      const doc = await BookingModel.findById(bookingId)
        .select({ rideOtpHash: 0 })
        .lean<BookingDocument>()
        .exec();
      if (!doc) throw new AppError('NOT_FOUND', 'Booking not found');
      return sanitizeAdminBooking(doc);
    },

    async listAuditLogs(query) {
      const page = Math.max(1, Math.trunc(query.page ?? 1));
      const limit = Math.min(
        MAX_ADMIN_OPS_LIMIT,
        Math.max(1, Math.trunc(query.limit ?? DEFAULT_ADMIN_OPS_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const filter: Record<string, unknown> = {};
      if (query.entity) filter.entity = query.entity;
      if (query.entityId) filter.entityId = query.entityId;
      if (query.action) filter.action = query.action;
      if (query.actorId) filter.actorId = query.actorId;
      if (query.actorType) filter.actorType = query.actorType;

      const [items, total] = await Promise.all([
        AuditLogModel.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean<(AuditLog & { _id: Types.ObjectId })[]>()
          .exec(),
        AuditLogModel.countDocuments(filter).exec(),
      ]);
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

export interface AdminOpsRouterDependencies {
  ops: AdminOpsService;
  authenticateAdmin: RequestHandler;
}

const rideParamsSchema = z.object({ rideId: idSchema<'Ride'>() });
const bookingParamsSchema = z.object({ bookingId: idSchema<'Booking'>() });
const reviewParamsSchema = z.object({ reviewId: idSchema<'Review'>() });
const ticketParamsSchema = z.object({ ticketId: idSchema<'SupportTicket'>() });

const listRidesQuerySchema = z.object({
  status: RideStatus.schema.optional(),
  city_id: idSchema<'City'>().optional(),
  driver_id: idSchema<'User'>().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
});

const listBookingsQuerySchema = z.object({
  status: BookingStatus.schema.optional(),
  ride_id: idSchema<'Ride'>().optional(),
  passenger_id: idSchema<'User'>().optional(),
  driver_id: idSchema<'User'>().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
});

export const listAuditLogsQuerySchema = z
  .object({
    entity: z.string().trim().min(1).max(60).optional(),
    entity_id: z.string().trim().min(1).max(64).optional(),
    action: z.string().trim().min(1).max(80).optional(),
    actor_id: z.string().trim().min(1).max(64).optional(),
    actor_type: z.enum(['admin', 'user', 'system']).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
  })
  .strict();

const moderateReviewBodySchema = z
  .object({
    decision: z.enum(['visible', 'hidden']),
    reason: z.string().trim().min(1).max(300).optional(),
  })
  .strict();

function currentAdminId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'admin') throw new AppError('UNAUTHORIZED', 'Admin authentication required');
  return auth.adminId;
}

/**
 * Operational admin lookup & moderation routes (H02). Complements existing driver/vehicle review
 * (C08/C09), support queue/actions (G09), and SOS operations (G10).
 */
export function createAdminOpsRouter({
  ops,
  authenticateAdmin,
}: AdminOpsRouterDependencies): Router {
  const router = Router();

  router.get(
    '/admin/rides',
    authenticateAdmin,
    actorContext,
    requirePermission('rides.read'),
    validate({ query: listRidesQuerySchema }),
    async (req, res) => {
      const q = req.query as unknown as z.output<typeof listRidesQuerySchema>;
      const result = await ops.listRides({
        page: q.page,
        limit: q.limit,
        ...(q.status ? { status: q.status } : {}),
        ...(q.city_id ? { cityId: q.city_id } : {}),
        ...(q.driver_id ? { driverId: q.driver_id } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.get(
    '/admin/rides/:rideId',
    authenticateAdmin,
    actorContext,
    requirePermission('rides.read'),
    validate({ params: rideParamsSchema }),
    async (req, res) => {
      const { rideId } = req.params as { rideId: string };
      const ride = await ops.getRide(rideId);
      res.status(200).json(successBody(ride, 'OK'));
    },
  );

  router.get(
    '/admin/bookings',
    authenticateAdmin,
    actorContext,
    requirePermission('bookings.read'),
    validate({ query: listBookingsQuerySchema }),
    async (req, res) => {
      const q = req.query as unknown as z.output<typeof listBookingsQuerySchema>;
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
  );

  router.get(
    '/admin/bookings/:bookingId',
    authenticateAdmin,
    actorContext,
    requirePermission('bookings.read'),
    validate({ params: bookingParamsSchema }),
    async (req, res) => {
      const { bookingId } = req.params as { bookingId: string };
      const booking = await ops.getBooking(bookingId);
      res.status(200).json(successBody(booking, 'OK'));
    },
  );

  router.put(
    '/admin/reviews/:reviewId/moderate',
    authenticateAdmin,
    actorContext,
    requirePermission('reviews.moderate'),
    validate({ params: reviewParamsSchema, body: moderateReviewBodySchema }),
    async (req, res) => {
      const { reviewId } = req.params as { reviewId: string };
      const body = req.body as z.output<typeof moderateReviewBodySchema>;
      const review = await ops.moderateReview({
        reviewId,
        decision: body.decision,
        adminId: currentAdminId(req.auth),
        ...(body.reason ? { reason: body.reason } : {}),
      });
      res.status(200).json(successBody(review, 'Review moderated'));
    },
  );

  router.get(
    '/admin/support/tickets/:ticketId',
    authenticateAdmin,
    actorContext,
    requirePermission('support.read'),
    validate({ params: ticketParamsSchema }),
    async (req, res) => {
      const { ticketId } = req.params as { ticketId: string };
      const ticket = await ops.getSupportTicket(ticketId);
      res.status(200).json(successBody(ticket, 'OK'));
    },
  );

  router.get(
    '/admin/dashboard/summary',
    authenticateAdmin,
    actorContext,
    requirePermission('dashboard.view'),
    async (req, res) => {
      if (req.auth?.kind !== 'admin') {
        throw new AppError('UNAUTHORIZED', 'Admin authentication required');
      }
      const data = await ops.getDashboardSummary(req.auth.permissions);
      res.status(200).json(successBody(data, 'OK'));
    },
  );

  router.get(
    '/admin/audit-logs',
    authenticateAdmin,
    actorContext,
    requirePermission('audit.read'),
    validate({ query: listAuditLogsQuerySchema }),
    async (req, res) => {
      const q = req.query as unknown as z.output<typeof listAuditLogsQuerySchema>;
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
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
