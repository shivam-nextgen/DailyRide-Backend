import type { SupportTicketDto } from '../interfaces/support.interface.js';
import type { SupportTicketDocument } from '../models/support-ticket.model.js';

/** Converts a persisted `SupportTicketDocument` into its public `SupportTicketDto`. */
export function toSupportTicketDto(doc: SupportTicketDocument): SupportTicketDto {
  return {
    id: doc._id.toHexString(),
    ticketCode: doc.ticketCode,
    userId: doc.userId.toHexString(),
    userRole: doc.userRole,
    category: doc.category,
    priority: doc.priority,
    status: doc.status,
    subject: doc.subject,
    description: doc.description,
    bookingId: doc.bookingId?.toHexString() ?? null,
    rideId: doc.rideId?.toHexString() ?? null,
    assignedAdminId: doc.assignedAdminId?.toHexString() ?? null,
    resolutionNote: doc.resolutionNote ?? null,
    messages: doc.messages.map((message) => ({
      senderKind: message.senderKind,
      senderId: message.senderId.toHexString(),
      body: message.body,
      attachments: message.attachments.map((attachment) => ({ ...attachment })),
      createdAt: message.createdAt.toISOString(),
    })),
    resolvedAt: doc.resolvedAt?.toISOString() ?? null,
    closedAt: doc.closedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}
