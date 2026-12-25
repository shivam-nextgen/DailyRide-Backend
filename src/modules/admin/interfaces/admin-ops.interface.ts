import type { Types } from 'mongoose';
import type { AuditLog } from '@/modules/audit/audit.model.js';
import type { BookingDocument } from '@/modules/bookings/booking.model.js';
import type { ReviewDto } from '@/modules/reviews/index.js';
import type { RideDocument } from '@/modules/rides/ride.model.js';
import type { SupportTicketDto } from '@/modules/support/support-ticket.service.js';
import type { BookingStatus, RideStatus } from '@/types/enums.js';
import type { Permission } from '@/types/permissions.js';

/** Query filters for admin ride inspection. */
export interface AdminRideQuery {
  status?: RideStatus | undefined;
  cityId?: string | undefined;
  driverId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Query filters for admin booking inspection. */
export interface AdminBookingQuery {
  status?: BookingStatus | undefined;
  rideId?: string | undefined;
  passengerId?: string | undefined;
  driverId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Sanitized booking DTO exposed to admin operations (excludes `rideOtpHash`). */
export interface AdminBookingDto {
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

/** Operational ride summary DTO exposed to admins. */
export interface AdminRideDto {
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

/** Paginated list response matching the admin OpenAPI contract. */
export interface AdminPaginatedDto<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

/** Query filters for searching immutable audit logs. */
export interface AdminAuditLogQuery {
  entity?: string | undefined;
  entityId?: string | undefined;
  action?: string | undefined;
  actorId?: string | undefined;
  actorType?: 'admin' | 'user' | 'system' | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Redacted audit entry DTO returned to authorized admins. */
export interface AdminAuditLogDto {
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

/** Permission-scoped operational KPI summary returned to the admin dashboard. */
export interface AdminDashboardSummaryDto {
  drivers: { pending: number; approved: number; suspended: number } | null;
  vehicles: { pending: number; approved: number; suspended: number } | null;
  config: { activeDocumentTypes: number; activeVehicleTypes: number } | null;
  rides: { active: number; scheduled: number } | null;
  support: { open: number } | null;
  sos: { active: number } | null;
  bookings: { settlementExceptions: number } | null;
  generatedAt: string;
}

/** Persistence port for operational admin reads across domain collections. */
export interface AdminOpsRepository {
  countDriverStatuses(): Promise<{ pending: number; approved: number; suspended: number }>;
  countVehicleStatuses(): Promise<{ pending: number; approved: number; suspended: number }>;
  countActiveConfigTypes(): Promise<{ activeDocumentTypes: number; activeVehicleTypes: number }>;
  countRideStatuses(): Promise<{ active: number; scheduled: number }>;
  countOpenSupportTickets(): Promise<{ open: number }>;
  countActiveSosAlerts(): Promise<{ active: number }>;
  countSettlementExceptions(): Promise<{ settlementExceptions: number }>;
  listRides(
    filter: Record<string, unknown>,
    skip: number,
    limit: number,
  ): Promise<{ items: RideDocument[]; total: number }>;
  findRideById(rideId: string): Promise<RideDocument | null>;
  listBookings(
    filter: Record<string, unknown>,
    skip: number,
    limit: number,
  ): Promise<{ items: BookingDocument[]; total: number }>;
  findBookingById(bookingId: string): Promise<BookingDocument | null>;
  listAuditLogs(
    filter: Record<string, unknown>,
    skip: number,
    limit: number,
  ): Promise<{ items: (AuditLog & { _id: Types.ObjectId })[]; total: number }>;
}

/** Public operational admin service contract. */
export interface AdminOpsService {
  /** Aggregates dashboard metrics scoped strictly to the caller's granted permissions. */
  getDashboardSummary(permissions: ReadonlySet<Permission>): Promise<AdminDashboardSummaryDto>;
  listRides(query: AdminRideQuery): Promise<AdminPaginatedDto<AdminRideDto>>;
  getRide(rideId: string): Promise<AdminRideDto>;
  listBookings(query: AdminBookingQuery): Promise<AdminPaginatedDto<AdminBookingDto>>;
  getBooking(bookingId: string): Promise<AdminBookingDto>;
  listAuditLogs(query: AdminAuditLogQuery): Promise<AdminPaginatedDto<AdminAuditLogDto>>;
  moderateReview(input: {
    reviewId: string;
    decision: 'visible' | 'hidden';
    adminId: string;
    reason?: string | undefined;
  }): Promise<ReviewDto>;
  getSupportTicket(ticketId: string): Promise<SupportTicketDto>;
}

export type AdminBookingView = AdminBookingDto;
export type AdminRideView = AdminRideDto;
export type AdminAuditLogView = AdminAuditLogDto;
export type AdminPaginated<T> = AdminPaginatedDto<T>;
export type AdminDashboardSummary = AdminDashboardSummaryDto;
