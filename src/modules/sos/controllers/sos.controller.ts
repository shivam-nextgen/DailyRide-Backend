import type { RequestHandler } from 'express';
import type { z } from 'zod';
import { getAuthenticatedAdminId, getAuthenticatedUser } from '@/middlewares/index.js';
import { successBody } from '@/utils/response.js';
import type { SosService } from '../interfaces/sos.interface.js';
import type {
  escalateSosBodySchema,
  listAdminSosQuerySchema,
  resolveSosBodySchema,
  TriggerSosBody,
} from '../validations/sos.validation.js';

/** HTTP controller adapters for passenger/driver SOS alerts and admin triage. */
export interface SosController {
  triggerSos: RequestHandler;
  listMyAlerts: RequestHandler;
  listAdminAlerts: RequestHandler;
  escalateSos: RequestHandler;
  resolveSos: RequestHandler;
}

/** Creates the HTTP controller adapter delegating SOS operations to `SosService`. */
export function createSosController(sos: SosService): SosController {
  return {
    async triggerSos(req, res) {
      const user = getAuthenticatedUser(req);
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

    async listMyAlerts(req, res) {
      const user = getAuthenticatedUser(req);
      const items = await sos.listMyAlerts(user.userId);
      res.status(200).json(successBody({ items }, 'OK'));
    },

    async listAdminAlerts(req, res) {
      const query = req.query as unknown as z.output<typeof listAdminSosQuerySchema>;
      const result = await sos.listAdminAlerts({
        page: query.page,
        limit: query.limit,
        ...(query.status ? { status: query.status } : {}),
      });
      res.status(200).json(successBody(result, 'OK'));
    },

    async escalateSos(req, res) {
      const adminId = getAuthenticatedAdminId(req);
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

    async resolveSos(req, res) {
      const adminId = getAuthenticatedAdminId(req);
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
  };
}
