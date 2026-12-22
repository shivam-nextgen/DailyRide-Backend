import { Router, type RequestHandler } from 'express';
import { AppError } from '../../errors/app-error.js';
import { actorContext } from '../../middlewares/actor-context.js';
import { requirePermission, requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { SupportTicketService } from './support-ticket.service.js';
import {
  assignTicketBodySchema,
  createTicketBodySchema,
  listAdminTicketsQuerySchema,
  listMyTicketsQuerySchema,
  ticketMessageBodySchema,
  ticketParamsSchema,
  transitionTicketStatusBodySchema,
  type CreateTicketBody,
  type TicketMessageBody,
} from './support.validation.js';
import type { z } from 'zod';

export interface SupportRouterDependencies {
  support: SupportTicketService;
  authenticate: RequestHandler;
  authenticateAdmin: RequestHandler;
}

function currentUser(auth: Express.Request['auth']) {
  if (auth?.kind !== 'user') throw new AppError('UNAUTHORIZED', 'Authentication required');
  return auth;
}

function currentAdminId(auth: Express.Request['auth']): string {
  if (auth?.kind !== 'admin') throw new AppError('UNAUTHORIZED', 'Admin authentication required');
  return auth.adminId;
}

export function createSupportRouter({
  support,
  authenticate,
  authenticateAdmin,
}: SupportRouterDependencies): Router {
  const router = Router();
  const usersOnly = requireUserRole('passenger', 'driver');

  // --- Passenger / Driver endpoints ---
  router.post(
    '/support/tickets',
    authenticate,
    usersOnly,
    validate({ body: createTicketBodySchema }),
    async (req, res) => {
      const user = currentUser(req.auth);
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
  );

  router.get(
    '/support/tickets',
    authenticate,
    usersOnly,
    validate({ query: listMyTicketsQuerySchema }),
    async (req, res) => {
      const user = currentUser(req.auth);
      const query = req.query as unknown as z.output<typeof listMyTicketsQuerySchema>;
      const result = await support.listMyTickets({
        userId: user.userId,
        page: query.page,
        limit: query.limit,
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.get(
    '/support/tickets/:ticketId',
    authenticate,
    usersOnly,
    validate({ params: ticketParamsSchema }),
    async (req, res) => {
      const user = currentUser(req.auth);
      const { ticketId } = req.params as { ticketId: string };
      const ticket = await support.getMyTicket(ticketId, user.userId);
      res.status(200).json(successBody(ticket, 'OK'));
    },
  );

  router.post(
    '/support/tickets/:ticketId/messages',
    authenticate,
    usersOnly,
    validate({ params: ticketParamsSchema, body: ticketMessageBodySchema }),
    async (req, res) => {
      const user = currentUser(req.auth);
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
  );

  // --- Admin endpoints ---
  router.get(
    '/admin/support/tickets',
    authenticateAdmin,
    actorContext,
    requirePermission('support.read'),
    validate({ query: listAdminTicketsQuerySchema }),
    async (req, res) => {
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
  );

  router.put(
    '/admin/support/tickets/:ticketId/assign',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: assignTicketBodySchema }),
    async (req, res) => {
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as z.output<typeof assignTicketBodySchema>;
      const ticket = await support.assignTicket({
        ticketId,
        assignedAdminId: body.assigned_admin_id,
      });
      res.status(200).json(successBody(ticket, 'Ticket assigned'));
    },
  );

  router.put(
    '/admin/support/tickets/:ticketId/status',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: transitionTicketStatusBodySchema }),
    async (req, res) => {
      const { ticketId } = req.params as { ticketId: string };
      const body = req.body as z.output<typeof transitionTicketStatusBodySchema>;
      const ticket = await support.transitionStatus({
        ticketId,
        status: body.status,
        ...(body.resolution_note ? { resolutionNote: body.resolution_note } : {}),
      });
      res.status(200).json(successBody(ticket, 'Ticket status updated'));
    },
  );

  router.post(
    '/admin/support/tickets/:ticketId/messages',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: ticketMessageBodySchema }),
    async (req, res) => {
      const adminId = currentAdminId(req.auth);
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
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
export function inertSupportDependencies(): SupportRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert support dependencies cannot handle requests');
  };
  const inertAuth: RequestHandler = (_req, _res, next) => {
    next(new Error('Inert support dependencies cannot handle requests'));
  };
  return {
    support: {
      createTicket: unavailable,
      listMyTickets: unavailable,
      getMyTicket: unavailable,
      addUserMessage: unavailable,
      listAdminTickets: unavailable,
      getAdminTicket: unavailable,
      assignTicket: unavailable,
      transitionStatus: unavailable,
      addAdminReply: unavailable,
    },
    authenticate: inertAuth,
    authenticateAdmin: inertAuth,
  };
}
