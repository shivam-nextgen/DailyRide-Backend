import { z } from 'zod';
import { SosStatus } from './sos.model.js';

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;
const E164_REGEX = /^\+[1-9]\d{7,14}$/;

export const sosAlertParamsSchema = z.object({
  alertId: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid SOS alert ID'),
});

export const emergencyContactSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    phone: z.string().regex(E164_REGEX, 'Phone must be in E.164 format'),
    email: z.email().max(254).optional(),
  })
  .strict();

export const triggerSosBodySchema = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
    booking_id: z.string().regex(OBJECT_ID_REGEX).optional(),
    ride_id: z.string().regex(OBJECT_ID_REGEX).optional(),
    note: z.string().trim().min(1).max(500).optional(),
    emergency_contacts: z.array(emergencyContactSchema).max(5).optional(),
  })
  .strict();

export type TriggerSosBody = z.infer<typeof triggerSosBodySchema>;

export const listAdminSosQuerySchema = z.object({
  status: SosStatus.schema.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const escalateSosBodySchema = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export const resolveSosBodySchema = z
  .object({
    status: z.enum(['resolved', 'false_alarm']),
    resolution_note: z.string().trim().min(3).max(500),
  })
  .strict();
