export type {
  AddMessageInput,
  AdminTicketFilter,
  CreateTicketInput,
  PaginatedTickets,
  SupportMessageDto,
  SupportRouterDependencies,
  SupportTicketDto,
  SupportTicketService,
  SupportTicketStore,
} from './interfaces/support.interface.js';
export {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_TICKET_TRANSITIONS,
  canTransitionTicketStatus,
  deriveInitialPriority,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  SupportCategory,
  SupportPriority,
  SupportStatus,
  SupportTicketModel,
  type AllowedAttachmentMime,
  type SupportAttachment,
  type SupportMessage,
  type SupportTicket,
  type SupportTicketDocument,
} from './models/support-ticket.model.js';
export { createSupportRouter, inertSupportDependencies } from './routes/support.routes.js';
export {
  createSupportTicketService,
  DEFAULT_TICKET_PAGE_LIMIT,
  MAX_ADMIN_TICKET_LIMIT,
  MAX_USER_TICKET_LIMIT,
} from './services/support-ticket.service.js';
export {
  assignTicketBodySchema,
  attachmentSchema,
  createTicketBodySchema,
  listAdminTicketsQuerySchema,
  listMyTicketsQuerySchema,
  ticketMessageBodySchema,
  ticketParamsSchema,
  transitionTicketStatusBodySchema,
  type CreateTicketBody,
  type TicketMessageBody,
} from './validations/support.validation.js';
