import type { RequestHandler } from 'express';
import type { UserRole } from '@/types/enums.js';
import type {
  SupportAttachment,
  SupportCategory,
  SupportMessage,
  SupportPriority,
  SupportStatus,
  SupportTicket,
  SupportTicketDocument,
} from '../models/support-ticket.model.js';

/** Serialized support thread message returned inside `SupportTicketDto`. */
export interface SupportMessageDto {
  senderKind: 'user' | 'admin';
  senderId: string;
  body: string;
  attachments: SupportAttachment[];
  createdAt: string;
}

/** Public support ticket DTO returned to ticket owners and support admins. */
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

/** Input payload for creating a passenger or driver support ticket. */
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

/** Input payload for appending a reply message to an existing support ticket. */
export interface AddMessageInput {
  ticketId: string;
  senderId: string;
  body: string;
  attachments?: SupportAttachment[] | undefined;
}

/** Admin filter and pagination parameters for listing support tickets. */
export interface AdminTicketFilter {
  status?: SupportStatus | undefined;
  priority?: SupportPriority | undefined;
  assignedAdminId?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Persistence boundary for support ticket threads. */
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

/** Paginated support ticket listing returned to users and admins. */
export interface PaginatedTickets {
  items: SupportTicketDto[];
  page: number;
  limit: number;
  total: number;
  hasNext: boolean;
}

/** Support ticket service governing user/admin threads, assignments, and state transitions. */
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

/** Dependencies required to mount the support HTTP router. */
export interface SupportRouterDependencies {
  support: SupportTicketService;
  authenticate: RequestHandler;
  authenticateAdmin: RequestHandler;
}
