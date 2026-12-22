import { z } from 'zod';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  SupportCategory,
  SupportPriority,
  SupportStatus,
} from './support-ticket.model.js';

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

export const attachmentSchema = z
  .object({
    objectKey: z.string().trim().min(5).max(256),
    mimeType: z.enum(ALLOWED_ATTACHMENT_MIME_TYPES),
    sizeBytes: z.number().int().min(1).max(MAX_ATTACHMENT_SIZE_BYTES),
    originalName: z.string().trim().min(1).max(120),
  })
  .strict();

export const ticketParamsSchema = z.object({
  ticketId: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid ticket ID'),
});

export const createTicketBodySchema = z
  .object({
    category: SupportCategory.schema,
    subject: z.string().trim().min(3).max(160),
    description: z.string().trim().min(5).max(2000),
    booking_id: z.string().regex(OBJECT_ID_REGEX).optional(),
    ride_id: z.string().regex(OBJECT_ID_REGEX).optional(),
    attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict();

export type CreateTicketBody = z.infer<typeof createTicketBodySchema>;

export const ticketMessageBodySchema = z
  .object({
    body: z.string().trim().min(1).max(2000),
    attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict();

export type TicketMessageBody = z.infer<typeof ticketMessageBodySchema>;

export const listMyTicketsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const listAdminTicketsQuerySchema = z.object({
  status: SupportStatus.schema.optional(),
  priority: SupportPriority.schema.optional(),
  assigned_admin_id: z.string().regex(OBJECT_ID_REGEX).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const assignTicketBodySchema = z
  .object({
    assigned_admin_id: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid admin ID'),
  })
  .strict();

export const transitionTicketStatusBodySchema = z
  .object({
    status: SupportStatus.schema,
    resolution_note: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
