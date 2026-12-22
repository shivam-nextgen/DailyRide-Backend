import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import { AppError } from '../../errors/app-error.js';
import type { UserRole } from '../../types/enums.js';
import {
  canTransitionTicketStatus,
  deriveInitialPriority,
  SupportTicketModel,
  type SupportAttachment,
  type SupportCategory,
  type SupportMessage,
  type SupportPriority,
  type SupportStatus,
  type SupportTicket,
  type SupportTicketDocument,
} from './support-ticket.model.js';

export const DEFAULT_TICKET_PAGE_LIMIT = 20;
export const MAX_USER_TICKET_LIMIT = 50;
export const MAX_ADMIN_TICKET_LIMIT = 100;

export interface SupportMessageDto {
  senderKind: 'user' | 'admin';
  senderId: string;
  body: string;
  attachments: SupportAttachment[];
  createdAt: string;
}

export interface SupportTicketDto {
  id: string;
  ticketCode: string;
  userId: string;
  userRole: UserRole;
  category: SupportCategory;
  priority: SupportPriority;
  status: SupportStatus;
  subject: string;
  description: string;
  bookingId: string | null;
  rideId: string | null;
  assignedAdminId: string | null;
  resolutionNote: string | null;
  messages: SupportMessageDto[];
  resolvedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTicketInput {
  userId: string;
  userRole: UserRole;
  category: SupportCategory;
  subject: string;
  description: string;
  bookingId?: string | undefined;
  rideId?: string | undefined;
  attachments?: SupportAttachment[] | undefined;
}

export interface AddMessageInput {
  ticketId: string;
  senderId: string;
  body: string;
  attachments?: SupportAttachment[] | undefined;
}

export interface AdminTicketFilter {
  status?: SupportStatus | undefined;
  priority?: SupportPriority | undefined;
  assignedAdminId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

export interface SupportTicketStore {
  create(doc: SupportTicket): Promise<SupportTicketDocument>;
  findById(ticketId: string): Promise<SupportTicketDocument | null>;
  listByUser(
    userId: string,
    skip: number,
    limit: number,
  ): Promise<{ items: SupportTicketDocument[]; total: number }>;
  listForAdmin(
    filter: { status?: SupportStatus; priority?: SupportPriority; assignedAdminId?: string },
    skip: number,
    limit: number,
  ): Promise<{ items: SupportTicketDocument[]; total: number }>;
  appendMessage(
    ticketId: string,
    message: SupportMessage,
    nextStatus?: SupportStatus,
  ): Promise<SupportTicketDocument | null>;
  updateFields(
    ticketId: string,
    set: Record<string, unknown>,
  ): Promise<SupportTicketDocument | null>;
}

const defaultStore: SupportTicketStore = {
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

function assertAttachmentOwnership(
  attachments: readonly SupportAttachment[] | undefined,
  ownerPrefix: string,
): SupportAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  for (const att of attachments) {
    if (!att.objectKey.startsWith(ownerPrefix) || att.objectKey.includes('..')) {
      throw new AppError('FORBIDDEN', 'Attachment reference is not owned by the caller');
    }
  }
  return [...attachments];
}

function generateTicketCode(): string {
  return `SUP-${randomBytes(4).toString('hex').toUpperCase()}`;
}

function toDto(doc: SupportTicketDocument): SupportTicketDto {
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
    messages: doc.messages.map((m) => ({
      senderKind: m.senderKind,
      senderId: m.senderId.toHexString(),
      body: m.body,
      attachments: m.attachments.map((a) => ({ ...a })),
      createdAt: m.createdAt.toISOString(),
    })),
    resolvedAt: doc.resolvedAt?.toISOString() ?? null,
    closedAt: doc.closedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export interface PaginatedTickets {
  items: SupportTicketDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

export interface SupportTicketService {
  createTicket(input: CreateTicketInput): Promise<SupportTicketDto>;
  listMyTickets(input: {
    userId: string;
    page?: number;
    limit?: number;
  }): Promise<PaginatedTickets>;
  getMyTicket(ticketId: string, userId: string): Promise<SupportTicketDto>;
  addUserMessage(input: AddMessageInput): Promise<SupportTicketDto>;
  listAdminTickets(filter: AdminTicketFilter): Promise<PaginatedTickets>;
  getAdminTicket(ticketId: string): Promise<SupportTicketDto>;
  assignTicket(input: { ticketId: string; assignedAdminId: string }): Promise<SupportTicketDto>;
  transitionStatus(input: {
    ticketId: string;
    status: SupportStatus;
    resolutionNote?: string | undefined;
  }): Promise<SupportTicketDto>;
  addAdminReply(input: AddMessageInput): Promise<SupportTicketDto>;
}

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
      return toDto(created);
    },

    async listMyTickets(input) {
      const page = Math.max(1, Math.trunc(input.page ?? 1));
      const limit = Math.min(
        MAX_USER_TICKET_LIMIT,
        Math.max(1, Math.trunc(input.limit ?? DEFAULT_TICKET_PAGE_LIMIT)),
      );
      const skip = (page - 1) * limit;
      const { items, total } = await store.listByUser(input.userId, skip, limit);
      return { items: items.map(toDto), page, limit, total, hasNext: skip + items.length < total };
    },

    async getMyTicket(ticketId, userId) {
      const ticket = await store.findById(ticketId);
      // Uniform 404 prevents ticket ID enumeration / IDOR.
      if (!ticket || ticket.userId.toHexString() !== userId) {
        throw new AppError('NOT_FOUND', 'Support ticket not found');
      }
      return toDto(ticket);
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
      return toDto(updated);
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
      return { items: items.map(toDto), page, limit, total, hasNext: skip + items.length < total };
    },

    async getAdminTicket(ticketId) {
      const ticket = await store.findById(ticketId);
      if (!ticket) throw new AppError('NOT_FOUND', 'Support ticket not found');
      return toDto(ticket);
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
      return toDto(updated);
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
      return toDto(updated);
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
      return toDto(updated);
    },
  };
}
