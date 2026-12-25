import { Router, type RequestHandler } from 'express';
import { actorContext, requirePermission, requireUserRole, validate } from '@/middlewares/index.js';
import { createSosController } from '../controllers/sos.controller.js';
import type { SosRouterDependencies } from '../interfaces/sos.interface.js';
import {
  escalateSosBodySchema,
  listAdminSosQuerySchema,
  resolveSosBodySchema,
  sosAlertParamsSchema,
  triggerSosBodySchema,
} from '../validations/sos.validation.js';

/**
 * Flat Express router for passenger/driver safety SOS triggers and admin triage actions.
 */
export function createSosRouter({
  sos,
  authenticate,
  authenticateAdmin,
}: SosRouterDependencies): Router {
  const router = Router();
  const controller = createSosController(sos);
  const usersOnly = requireUserRole('passenger', 'driver');

  router.post(
    '/sos/alerts',
    authenticate,
    usersOnly,
    validate({ body: triggerSosBodySchema }),
    controller.triggerSos,
  );

  router.get('/sos/alerts', authenticate, usersOnly, controller.listMyAlerts);

  router.get(
    '/admin/sos/alerts',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.read'),
    validate({ query: listAdminSosQuerySchema }),
    controller.listAdminAlerts,
  );

  router.put(
    '/admin/sos/alerts/:alertId/escalate',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.manage'),
    validate({ params: sosAlertParamsSchema, body: escalateSosBodySchema }),
    controller.escalateSos,
  );

  router.put(
    '/admin/sos/alerts/:alertId/resolve',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.manage'),
    validate({ params: sosAlertParamsSchema, body: resolveSosBodySchema }),
    controller.resolveSos,
  );

  return router;
}

/**
 * Inert SOS router dependencies for OpenAPI route inspection without a database.
 * Never serves live requests.
 */
export function inertSosDependencies(): SosRouterDependencies {
  const unavailable = (): never => {
    throw new Error('Inert SOS dependencies cannot handle requests');
  };
  const inertAuth: RequestHandler = (_req, _res, next) => {
    next(new Error('Inert SOS dependencies cannot handle requests'));
  };
  return {
    sos: {
      triggerSos: unavailable,
      listMyAlerts: unavailable,
      listAdminAlerts: unavailable,
      escalateSos: unavailable,
      resolveSos: unavailable,
    },
    authenticate: inertAuth,
    authenticateAdmin: inertAuth,
  };
}
