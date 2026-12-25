import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '@/errors/app-error.js';
import { toSupportTicketDto } from '../helpers/support-mapper.helper.js';
import type { SupportTicketService, SupportTicketStore } from '../interfaces/support.interface.js';
import {
  canTransitionTicketStatus,
  deriveInitialPriority,
  type SupportAttachment,
  type SupportPriority,
  type SupportStatus,
} from '../models/support-ticket.model.js';
import { createSupportTicketRepository } from '../repositories/support-ticket.repository.js';

/** Default page size for user and admin ticket listings. */
export const DEFAULT_TICKET_PAGE_LIMIT = 20;
/** Maximum page size for end-user ticket listings. */
export const MAX_USER_TICKET_LIMIT = 50;
/** Maximum page size for admin ticket listings. */
export const MAX_ADMIN_TICKET_LIMIT = 100;

const defaultStore = createSupportTicketRepository();

function assertAttachmentOwnership(
  attachments: readonly SupportAttachment[] | undefined,
  ownerPrefix: string,
): SupportAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  for (const attachment of attachments) {
    if (!attachment.objectKey.startsWith(ownerPrefix) || attachment.objectKey.includes('..')) {
      throw new AppError('FORBIDDEN', 'Attachment reference is not owned by the caller');
    }
  }
  return [...attachments];
}

function generateTicketCode(): string {
  return `SUP-${randomBytes(4).toString('hex').toUpperCase()}`;
}

/**
 * Creates the customer/driver support ticket service enforcing caller attachment ownership,
 * uniform 404 ownership isolation, and explicit admin ticket state transitions.
 */
export function createSupportTicketService(
  deps: { store?: SupportTicketStore; clock?: () => Date } = {},
): SupportTicketService {
  const store = deps.store ?? defaultStore;
  const now = deps.clock ?? (() => new Date());

  return {
    async createTicket(input) {
      const attachments = assertAttachmentOwnership(input.attachments, `support/${input.userId}/`);
      const timestamp = now();
      const created = await store.create({
        ticketCode: generateTicketCode(),
        userId: new Types.ObjectId(input.userId),
        userRole: input.userRole,
        category: input.category,
        priority: deriveInitialPriority(input.category),
        status: 'open',
        subject: input.subject.trim(),
        description: input.description.trim(),
        ...(input.bookingId ? { bookingId: new Types.ObjectId(input.bookingId) } : {}),
        ...(input.rideId ? { rideId: new Types.ObjectId(input.rideId) } : {}),
        messages: [
          {
            senderKind: 'user',
            senderId: new Types.ObjectId(input.userId),
            body: input.description.trim(),
            attachments,
            createdAt: timestamp,
          },
        ],
      });
      return toSupportTicketDto(created);
    },

    async listMyTickets(input) {
      const page = Math.max(1, Math.trunc(input.page ?? 1));
      const limit = Math.min(
        MAX_USER_TICKET_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_TICKET_PAGE_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const { items, total } = await store.listByUser(input.userId, skip, limit);
      return {
        items: items.map(toSupportTicketDto),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getMyTicket(ticketId, userId) {
      const ticket = await store.findById(ticketId);
      // Uniform 404 prevents ticket ID enumeration / IDOR.
      if (!ticket || ticket.userId.toHexString() !== userId) {
        throw new AppError('NOT_FOUND', 'Support ticket not found');
      }
      return toSupportTicketDto(ticket);
    },

    async addUserMessage(input) {
      const ticket = await store.findById(input.ticketId);
      if (!ticket || ticket.userId.toHexString() !== input.senderId) {
        throw new AppError('NOT_FOUND', 'Support ticket not found');
      }
      if (ticket.status === 'closed') {
        throw new AppError('CONFLICT', 'Cannot reply to a closed support ticket');
      }
      const attachments = assertAttachmentOwnership(
        input.attachments,
        `support/${input.senderId}/`,
      );
      const nextStatus: SupportStatus | undefined =
        ticket.status === 'waiting_user' ? 'in_progress' : undefined;
      const updated = await store.appendMessage(
        input.ticketId,
        {
          senderKind: 'user',
          senderId: new Types.ObjectId(input.senderId),
          body: input.body.trim(),
          attachments,
          createdAt: now(),
        },
        nextStatus,
      );
      if (!updated) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toSupportTicketDto(updated);
    },

    async listAdminTickets(filter) {
      const page = Math.max(1, Math.trunc(filter.page ?? 1));
      const limit = Math.min(
        MAX_ADMIN_TICKET_LIMIT,
        Math.max(1, Math.trunc(filter.limit ?? DEFAULT_TICKET_PAGE_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const normalized: {
        status?: SupportStatus;
        priority?: SupportPriority;
        assignedAdminId?: string;
      } = {};
      if (filter.status) normalized.status = filter.status;
      if (filter.priority) normalized.priority = filter.priority;
      if (filter.assignedAdminId) normalized.assignedAdminId = filter.assignedAdminId;
      const { items, total } = await store.listForAdmin(normalized, skip, limit);
      return {
        items: items.map(toSupportTicketDto),
        page,
        limit,
        total,
        hasNext: skip + items.length < total,
      };
    },

    async getAdminTicket(ticketId) {
      const ticket = await store.findById(ticketId);
      if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toSupportTicketDto(ticket);
    },

    async assignTicket(input) {
      const ticket = await store.findById(input.ticketId);
      if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found');
      if (ticket.status === 'closed' || ticket.status === 'resolved') {
        throw new AppError('CONFLICT', `Cannot assign a ${ticket.status} support ticket`);
      }
      const nextStatus: SupportStatus = ticket.status === 'open' ? 'assigned' : ticket.status;
      const updated = await store.updateFields(input.ticketId, {
        assignedAdminId: new Types.ObjectId(input.assignedAdminId),
        status: nextStatus,
      });
      if (!updated) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toSupportTicketDto(updated);
    },

    async transitionStatus(input) {
      const ticket = await store.findById(input.ticketId);
      if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found');
      if (!canTransitionTicketStatus(ticket.status, input.status)) {
        throw new AppError(
          'CONFLICT',
          `Cannot transition ticket from "${ticket.status}" to "${input.status}"`,
        );
      }
      const timestamp = now();
      const set: Record<string, unknown> = { status: input.status };
      if (input.resolutionNote) set.resolutionNote = input.resolutionNote.trim();
      if (input.status === 'resolved') set.resolvedAt = timestamp;
      if (input.status === 'closed') set.closedAt = timestamp;
      const updated = await store.updateFields(input.ticketId, set);
      if (!updated) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toSupportTicketDto(updated);
    },

    async addAdminReply(input) {
      const ticket = await store.findById(input.ticketId);
      if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found');
      if (ticket.status === 'closed') {
        throw new AppError('CONFLICT', 'Cannot reply to a closed support ticket');
      }
      const attachments = assertAttachmentOwnership(
        input.attachments,
        `support/admin/${input.senderId}/`,
      );
      const updated = await store.appendMessage(input.ticketId, {
        senderKind: 'admin',
        senderId: new Types.ObjectId(input.senderId),
        body: input.body.trim(),
        attachments,
        createdAt: now(),
      });
      if (!updated) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toSupportTicketDto(updated);
    },
  };
}
