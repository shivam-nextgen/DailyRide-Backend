import type { RequestHandler } from 'express';
import type { z } from 'zod';
import { getAuthenticatedAdminId, getAuthenticatedUser } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { SupportTicketService } from '../interfaces/support.interface.js';
import type {
  assignTicketBodySchema,
  CreateTicketBody,
  listAdminTicketsQuerySchema,
  listMyTicketsQuerySchema,
  TicketMessageBody,
  transitionTicketStatusBodySchema,
} from '../validations/support.validation.js';

/** HTTP controller adapters for user support ticket threads and admin triage. */
export interface SupportController {
  createTicket: RequestHandler;
  listMyTickets: RequestHandler;
  getMyTicket: RequestHandler;
  addUserMessage: RequestHandler;
  listAdminTickets: RequestHandler;
  assignTicket: RequestHandler;
  transitionStatus: RequestHandler;
  addAdminReply: RequestHandler;
}

/** Creates the HTTP controller adapter delegating support requests to `SupportTicketService`. */
export function createSupportController(support: SupportTicketService): SupportController {
  return {
    async createTicket(req, res) {
      const user = getAuthenticatedUser(req);
      const body = req.body as CreateTicketBody;
      const ticket = await support.createTicket({
        userId: user.userId,
        userRole: user.role,
        category: body.category,
        subject: body.subject,
        description: body.description,
        ...(body.booking_id ? { bookingId: body.booking_id } : {}),
        ...(body.ride_id ? { rideId: body.ride_id } : {}),
        ...(body.attachments ? { attachments: body.attachments } : {}),
      });
      res.status(201).json(successBody(ticket, 'Support ticket created'));
    },

    async listMyTickets(req, res) {
      const user = getAuthenticatedUser(req);
      const query = req.query as unknown as z.output<typeof listMyTicketsQuerySchema>;
      const result = await support.listMyTickets({
        userId: user.userId,
        page: query.page,
        limit: query.limit,
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async getMyTicket(req, res) {
      const user = getAuthenticatedUser(req);
      const { ticketId } = req.params as { ticketId: string };
      const ticket = await support.getMyTicket(ticketId, user.userId);
      res.status(200).json(successBody(ticket, 'OK'));
    },

    async addUserMessage(req, res) {
      const user = getAuthenticatedUser(req);
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as TicketMessageBody;
      const ticket = await support.addUserMessage({
        ticketId,
        senderId: user.userId,
        body: body.body,
        ...(body.attachments ? { attachments: body.attachments } : {}),
      });
      res.status(201).json(successBody(ticket, 'Message added'));
    },

    async listAdminTickets(req, res) {
      const query = req.query as unknown as z.output<typeof listAdminTicketsQuerySchema>;
      const result = await support.listAdminTickets({
        page: query.page,
        limit: query.limit,
        ...(query.status ? { status: query.status } : {}),
        ...(query.priority ? { priority: query.priority } : {}),
        ...(query.assigned_admin_id ? { assignedAdminId: query.assigned_admin_id } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async assignTicket(req, res) {
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as z.output<typeof assignTicketBodySchema>;
      const ticket = await support.assignTicket({
        ticketId,
        assignedAdminId: body.assigned_admin_id,
      });
      res.status(200).json(successBody(ticket, 'Ticket assigned'));
    },

    async transitionStatus(req, res) {
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as z.output<typeof transitionTicketStatusBodySchema>;
      const ticket = await support.transitionStatus({
        ticketId,
        status: body.status,
        ...(body.resolution_note ? { resolutionNote: body.resolution_note } : {}),
      });
      res.status(200).json(successBody(ticket, 'Ticket status updated'));
    },

    async addAdminReply(req, res) {
      const adminId = getAuthenticatedAdminId(req);
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as TicketMessageBody;
      const ticket = await support.addAdminReply({
        ticketId,
        senderId: adminId,
        body: body.body,
        ...(body.attachments ? { attachments: body.attachments } : {}),
      });
      res.status(201).json(successBody(ticket, 'Admin reply added'));
    },
  };
}
