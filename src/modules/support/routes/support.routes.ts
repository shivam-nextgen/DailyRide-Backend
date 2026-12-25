import { Router, type RequestHandler } from 'express';
import { actorContext, requirePermission, requireUserRole, validate } from '@/middlewares/index.js';
import { createSupportController } from '../controllers/support.controller.js';
import type { SupportRouterDependencies } from '../interfaces/support.interface.js';
import {
  assignTicketBodySchema,
  createTicketBodySchema,
  listAdminTicketsQuerySchema,
  listMyTicketsQuerySchema,
  ticketMessageBodySchema,
  ticketParamsSchema,
  transitionTicketStatusBodySchema,
} from '../validations/support.validation.js';

/**
 * Flat Express router for passenger/driver support ticket workflows and admin triage endpoints.
 */
export function createSupportRouter({
  support,
  authenticate,
  authenticateAdmin,
}: SupportRouterDependencies): Router {
  const router = Router();
  const controller = createSupportController(support);
  const usersOnly = requireUserRole('passenger', 'driver');

  router.post(
    '/support/tickets',
    authenticate,
    usersOnly,
    validate({ body: createTicketBodySchema }),
    controller.createTicket,
  );

  router.get(
    '/support/tickets',
    authenticate,
    usersOnly,
    validate({ query: listMyTicketsQuerySchema }),
    controller.listMyTickets,
  );

  router.get(
    '/support/tickets/:ticketId',
    authenticate,
    usersOnly,
    validate({ params: ticketParamsSchema }),
    controller.getMyTicket,
  );

  router.post(
    '/support/tickets/:ticketId/messages',
    authenticate,
    usersOnly,
    validate({ params: ticketParamsSchema, body: ticketMessageBodySchema }),
    controller.addUserMessage,
  );

  router.get(
    '/admin/support/tickets',
    authenticateAdmin,
    actorContext,
    requirePermission('support.read'),
    validate({ query: listAdminTicketsQuerySchema }),
    controller.listAdminTickets,
  );

  router.put(
    '/admin/support/tickets/:ticketId/assign',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: assignTicketBodySchema }),
    controller.assignTicket,
  );

  router.put(
    '/admin/support/tickets/:ticketId/status',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: transitionTicketStatusBodySchema }),
    controller.transitionStatus,
  );

  router.post(
    '/admin/support/tickets/:ticketId/messages',
    authenticateAdmin,
    actorContext,
    requirePermission('support.manage'),
    validate({ params: ticketParamsSchema, body: ticketMessageBodySchema }),
    controller.addAdminReply,
  );

  return router;
}

/**
 * Inert support router dependencies for OpenAPI route inspection without a database.
 * Never serves live requests.
 */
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
