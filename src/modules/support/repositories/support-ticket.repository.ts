import { Types } from 'mongoose';
import type { SupportTicketStore } from '../interfaces/support.interface.js';
import { SupportTicketModel, type SupportTicketDocument } from '../models/support-ticket.model.js';

/** Creates the Mongoose-backed repository for support tickets and message threads. */
export function createSupportTicketRepository(): SupportTicketStore {
  return {
    async create(doc) {
      const created = await SupportTicketModel.create(doc);
      return created.toObject() as unknown as SupportTicketDocument;
    },

    async findById(ticketId) {
      if (!Types.ObjectId.isValid(ticketId)) return null;
      return SupportTicketModel.findById(ticketId).lean<SupportTicketDocument>().exec();
    },

    async listByUser(userId, skip, limit) {
      const query = { userId: new Types.ObjectId(userId) };
      const [items, total] = await Promise.all([
        SupportTicketModel.find(query)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean<SupportTicketDocument[]>()
          .exec(),
        SupportTicketModel.countDocuments(query).exec(),
      ]);
      return { items, total };
    },

    async listForAdmin(filter, skip, limit) {
      const query: Record<string, unknown> = {};
      if (filter.status) query.status = filter.status;
      if (filter.priority) query.priority = filter.priority;
      if (filter.assignedAdminId && Types.ObjectId.isValid(filter.assignedAdminId)) {
        query.assignedAdminId = new Types.ObjectId(filter.assignedAdminId);
      }
      const [items, total] = await Promise.all([
        SupportTicketModel.find(query)
          .sort({ priority: -1, createdAt: 1 })
          .skip(skip)
          .limit(limit)
          .lean<SupportTicketDocument[]>()
          .exec(),
        SupportTicketModel.countDocuments(query).exec(),
      ]);
      return { items, total };
    },

    async appendMessage(ticketId, message, nextStatus) {
      const update: Record<string, unknown> = { $push: { messages: message } };
      if (nextStatus) update.$set = { status: nextStatus };
      return SupportTicketModel.findByIdAndUpdate(ticketId, update, { returnDocument: 'after' })
        .lean<SupportTicketDocument>()
        .exec();
    },

    async updateFields(ticketId, set) {
      return SupportTicketModel.findByIdAndUpdate(
        ticketId,
        { $set: set },
        { returnDocument: 'after' },
      )
        .lean<SupportTicketDocument>()
        .exec();
    },
  };
}
