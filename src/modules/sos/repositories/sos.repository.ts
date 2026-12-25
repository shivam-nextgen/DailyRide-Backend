import { Types } from 'mongoose';
import { BookingModel } from '@/modules/bookings/index.js';
import type { SosStore } from '../interfaces/sos.interface.js';
import { SosAlertModel, type SosAlertDocument } from '../models/sos.model.js';

/** Creates the Mongoose-backed repository for SOS alerts and booking participant lookups. */
export function createSosRepository(): SosStore {
  return {
    async create(doc) {
      const created = await SosAlertModel.create(doc);
      return created.toObject() as unknown as SosAlertDocument;
    },

    async findById(alertId) {
      if (!Types.ObjectId.isValid(alertId)) return null;
      return SosAlertModel.findById(alertId).lean<SosAlertDocument>().exec();
    },

    async listByUser(userId, limit) {
      return SosAlertModel.find({ triggeredByUserId: new Types.ObjectId(userId) })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean<SosAlertDocument[]>()
        .exec();
    },

    async listForAdmin(filter, skip, limit) {
      const query: Record<string, unknown> = {};
      if (filter.status) query.status = filter.status;
      const [items, total] = await Promise.all([
        SosAlertModel.find(query)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<SosAlertDocument[]>()
          .exec(),
        SosAlertModel.countDocuments(query).exec(),
      ]);
      return { items, total };
    },

    async updateFields(alertId, set) {
      return SosAlertModel.findByIdAndUpdate(alertId, { $set: set }, { returnDocument: 'after' })
        .lean<SosAlertDocument>()
        .exec();
    },

    async findBookingParticipants(bookingId) {
      if (!Types.ObjectId.isValid(bookingId)) return null;
      const doc = await BookingModel.findById(bookingId)
        .select({ rideId: 1, passengerId: 1, driverId: 1 })
        .lean()
        .exec();
      if (!doc) return null;
      return {
        rideId: doc.rideId.toHexString(),
        passengerId: doc.passengerId.toHexString(),
        driverId: doc.driverId.toHexString(),
      };
    },
  };
}
