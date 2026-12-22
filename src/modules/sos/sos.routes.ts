import { Router, type RequestHandler } from 'express';
import type { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { actorContext } from '../../middlewares/actor-context.js';
import { requirePermission, requireUserRole } from '../../middlewares/authorize.js';
import { validate } from '../../middlewares/validate.js';
import { successBody } from '../../utils/response.js';
import type { SosService } from './sos.service.js';
import {
  escalateSosBodySchema,
  listAdminSosQuerySchema,
  resolveSosBodySchema,
  sosAlertParamsSchema,
  triggerSosBodySchema,
  type TriggerSosBody,
} from './sos.validation.js';

export interface SosRouterDependencies {
  sos: SosService;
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

export function createSosRouter({
  sos,
  authenticate,
  authenticateAdmin,
}: SosRouterDependencies): Router {
  const router = Router();
  const usersOnly = requireUserRole('passenger', 'driver');

  router.post(
    '/sos/alerts',
    authenticate,
    usersOnly,
    validate({ body: triggerSosBodySchema }),
    async (req, res) => {
      const user = currentUser(req.auth);
      const body = req.body as TriggerSosBody;
      const result = await sos.triggerSos({
        userId: user.userId,
        userRole: user.role,
        lat: body.lat,
        lng: body.lng,
        ...(body.booking_id ? { bookingId: body.booking_id } : {}),
        ...(body.ride_id ? { rideId: body.ride_id } : {}),
        ...(body.note ? { note: body.note } : {}),
        ...(body.emergency_contacts ? { emergencyContacts: body.emergency_contacts } : {}),
        ...(req.ip ? { ip: req.ip } : {}),
      });
      res.status(201).json(successBody(result, 'SOS alert triggered'));
    },
  );

  router.get('/sos/alerts', authenticate, usersOnly, async (req, res) => {
    const user = currentUser(req.auth);
    const items = await sos.listMyAlerts(user.userId);
    res.status(200).json(successBody({ items }, 'OK'));
  });

  router.get(
    '/admin/sos/alerts',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.read'),
    validate({ query: listAdminSosQuerySchema }),
    async (req, res) => {
      const query = req.query as unknown as z.output<typeof listAdminSosQuerySchema>;
      const result = await sos.listAdminAlerts({
        page: query.page,
        limit: query.limit,
        ...(query.status ? { status: query.status } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },
  );

  router.put(
    '/admin/sos/alerts/:alertId/escalate',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.manage'),
    validate({ params: sosAlertParamsSchema, body: escalateSosBodySchema }),
    async (req, res) => {
      const adminId = currentAdminId(req.auth);
      const { alertId } = req.params as { alertId: string };
      const body = req.body as z.output<typeof escalateSosBodySchema>;
      const alert = await sos.escalateSos({
        alertId,
        adminId,
        ...(body.reason ? { reason: body.reason } : {}),
        ...(req.ip ? { ip: req.ip } : {}),
      });
      res.status(200).json(successBody(alert, 'SOS alert escalated'));
    },
  );

  router.put(
    '/admin/sos/alerts/:alertId/resolve',
    authenticateAdmin,
    actorContext,
    requirePermission('sos.manage'),
    validate({ params: sosAlertParamsSchema, body: resolveSosBodySchema }),
    async (req, res) => {
      const adminId = currentAdminId(req.auth);
      const { alertId } = req.params as { alertId: string };
      const body = req.body as z.output<typeof resolveSosBodySchema>;
      const alert = await sos.resolveSos({
        alertId,
        adminId,
        status: body.status,
        resolutionNote: body.resolution_note,
        ...(req.ip ? { ip: req.ip } : {}),
      });
      res.status(200).json(successBody(alert, 'SOS alert updated'));
    },
  );

  return router;
}

/** Dependencies for listing routes (documentation checks) without a database. */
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
