import type { Types } from 'mongoose';
import type { AuditLog } from '@/modules/audit/audit.model.js';
import { redactForAudit } from '@/modules/audit/audit.service.js';
import type { BookingDocument } from '@/modules/bookings/booking.model.js';
import type { RideDocument } from '@/modules/rides/ride.model.js';
import type {
  AdminAuditLogDto,
  AdminBookingDto,
  AdminRideDto,
} from '../interfaces/admin-ops.interface.js';

/** Strips secrets like `rideOtpHash` before any booking leaves the operational admin layer. */
export function sanitizeAdminBooking(doc: BookingDocument): AdminBookingDto {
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

/** Projects a Mongoose ride document into the operational admin ride summary DTO. */
export function sanitizeAdminRide(doc: RideDocument): AdminRideDto {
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

/** Redacts sensitive fields defensively when serializing immutable audit log records. */
export function sanitizeAdminAuditLog(doc: AuditLog & { _id: Types.ObjectId }): AdminAuditLogDto {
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
