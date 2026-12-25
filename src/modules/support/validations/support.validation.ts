import { z } from 'zod';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  SupportCategory,
  SupportPriority,
  SupportStatus,
} from '../models/support-ticket.model.js';

const OBJECT_ID_REGEX = /^[0-9a-fA-F]{24}$/;

/** Schema validating private object-storage attachment references. */
export const attachmentSchema = z
  .object({
    objectKey: z.string().trim().min(5).max(256),
    mimeType: z.enum(ALLOWED_ATTACHMENT_MIME_TYPES),
    sizeBytes: z.number().int().min(1).max(MAX_ATTACHMENT_SIZE_BYTES),
    originalName: z.string().trim().min(1).max(120),
  })
  .strict();

/** Path params schema for support ticket endpoints. */
export const ticketParamsSchema = z.object({
  ticketId: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid ticket ID'),
});

/** Request body schema for `POST /support/tickets`. */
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

/** Request body schema for adding a user or admin reply message to a ticket. */
export const ticketMessageBodySchema = z
  .object({
    body: z.string().trim().min(1).max(2000),
    attachments: z.array(attachmentSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict();

export type TicketMessageBody = z.infer<typeof ticketMessageBodySchema>;

/** Query schema for `GET /support/tickets`. */
export const listMyTicketsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/** Query schema for `GET /admin/support/tickets`. */
export const listAdminTicketsQuerySchema = z.object({
  status: SupportStatus.schema.optional(),
  priority: SupportPriority.schema.optional(),
  assigned_admin_id: z.string().regex(OBJECT_ID_REGEX).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** Request body schema for `PUT /admin/support/tickets/:ticketId/assign`. */
export const assignTicketBodySchema = z
  .object({
    assigned_admin_id: z.string().regex(OBJECT_ID_REGEX, 'Must be a valid admin ID'),
  })
  .strict();

/** Request body schema for `PUT /admin/support/tickets/:ticketId/status`. */
export const transitionTicketStatusBodySchema = z
  .object({
    status: SupportStatus.schema,
    resolution_note: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
