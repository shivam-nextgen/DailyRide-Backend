import type { Types } from 'mongoose';
import { AuditLogModel, type AuditLog } from '@/modules/audit/audit.model.js';
import { BookingModel, type BookingDocument } from '@/modules/bookings/booking.model.js';
import { DocumentTypeModel } from '@/modules/driver/document.model.js';
import { DriverProfileModel } from '@/modules/driver/driver.model.js';
import { RideModel, type RideDocument } from '@/modules/rides/ride.model.js';
import { SosAlertModel } from '@/modules/sos/sos.model.js';
import { SupportTicketModel } from '@/modules/support/support-ticket.model.js';
import { VehicleModel, VehicleTypeModel } from '@/modules/vehicles/vehicle.model.js';
import { isObjectIdString } from '@/types/ids.js';
import type { AdminOpsRepository } from '../interfaces/admin-ops.interface.js';

/** Creates the Mongoose-backed operational read repository for admin dashboards and lookups. */
export function createAdminOpsRepository(): AdminOpsRepository {
  return {
    async countDriverStatuses() {
      const [pending, approved, suspended] = await Promise.all([
        DriverProfileModel.countDocuments({ kycStatus: 'pending' }).exec(),
        DriverProfileModel.countDocuments({ kycStatus: 'approved' }).exec(),
        DriverProfileModel.countDocuments({ kycStatus: 'suspended' }).exec(),
      ]);
      return { pending, approved, suspended };
    },

    async countVehicleStatuses() {
      const [pending, approved, suspended] = await Promise.all([
        VehicleModel.countDocuments({ status: 'pending' }).exec(),
        VehicleModel.countDocuments({ status: 'approved' }).exec(),
        VehicleModel.countDocuments({ status: 'suspended' }).exec(),
      ]);
      return { pending, approved, suspended };
    },

    async countActiveConfigTypes() {
      const [activeDocumentTypes, activeVehicleTypes] = await Promise.all([
        DocumentTypeModel.countDocuments({ isActive: true }).exec(),
        VehicleTypeModel.countDocuments({ isActive: true }).exec(),
      ]);
      return { activeDocumentTypes, activeVehicleTypes };
    },

    async countRideStatuses() {
      const [active, scheduled] = await Promise.all([
        RideModel.countDocuments({ status: 'started' }).exec(),
        RideModel.countDocuments({ status: 'scheduled' }).exec(),
      ]);
      return { active, scheduled };
    },

    async countOpenSupportTickets() {
      const open = await SupportTicketModel.countDocuments({
        status: { $in: ['open', 'assigned', 'in_progress', 'waiting_user'] },
      }).exec();
      return { open };
    },

    async countActiveSosAlerts() {
      const active = await SosAlertModel.countDocuments({
        status: { $in: ['triggered', 'acknowledged', 'escalated'] },
      }).exec();
      return { active };
    },

    async countSettlementExceptions() {
      const settlementExceptions = await BookingModel.countDocuments({
        $or: [{ paymentStatus: 'settlement_exception' }, { aboveHoldPaise: { $gt: 0 } }],
      }).exec();
      return { settlementExceptions };
    },

    async listRides(filter, skip, limit) {
      const [items, total] = await Promise.all([
        RideModel.find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<RideDocument[]>()
          .exec(),
        RideModel.countDocuments(filter).exec(),
      ]);
      return { items, total };
    },

    async findRideById(rideId) {
      if (!isObjectIdString(rideId)) return null;
      return RideModel.findById(rideId).lean<RideDocument>().exec();
    },

    async listBookings(filter, skip, limit) {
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
      return { items, total };
    },

    async findBookingById(bookingId) {
      if (!isObjectIdString(bookingId)) return null;
      return BookingModel.findById(bookingId)
        .select({ rideOtpHash: 0 })
        .lean<BookingDocument>()
        .exec();
    },

    async listAuditLogs(filter, skip, limit) {
      const [items, total] = await Promise.all([
        AuditLogModel.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit)
          .lean<(AuditLog & { _id: Types.ObjectId })[]>()
          .exec(),
        AuditLogModel.countDocuments(filter).exec(),
      ]);
      return { items, total };
    },
  };
}
