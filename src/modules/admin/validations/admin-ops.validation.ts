import { z } from 'zod';
import { BookingStatus, RideStatus } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';

export const MAX_ADMIN_OPS_LIMIT = 100;
export const DEFAULT_ADMIN_OPS_LIMIT = 20;

export const rideParamsSchema = z.object({ rideId: idSchema<'Ride'>() });
export type RideParams = z.output<typeof rideParamsSchema>;

export const bookingParamsSchema = z.object({ bookingId: idSchema<'Booking'>() });
export type BookingParams = z.output<typeof bookingParamsSchema>;

export const reviewParamsSchema = z.object({ reviewId: idSchema<'Review'>() });
export type ReviewParams = z.output<typeof reviewParamsSchema>;

export const ticketParamsSchema = z.object({ ticketId: idSchema<'SupportTicket'>() });
export type TicketParams = z.output<typeof ticketParamsSchema>;

/** Query schema for operational ride listing. */
export const listRidesQuerySchema = z.object({
  status: RideStatus.schema.optional(),
  city_id: idSchema<'City'>().optional(),
  driver_id: idSchema<'User'>().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
});
export type ListRidesQuery = z.output<typeof listRidesQuerySchema>;

/** Query schema for operational booking listing. */
export const listBookingsQuerySchema = z.object({
  status: BookingStatus.schema.optional(),
  ride_id: idSchema<'Ride'>().optional(),
  passenger_id: idSchema<'User'>().optional(),
  driver_id: idSchema<'User'>().optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
});
export type ListBookingsQuery = z.output<typeof listBookingsQuerySchema>;

/** Query schema for immutable audit log search. */
export const listAuditLogsQuerySchema = z
  .object({
    entity: z.string().trim().min(1).max(60).optional(),
    entity_id: z.string().trim().min(1).max(64).optional(),
    action: z.string().trim().min(1).max(80).optional(),
    actor_id: z.string().trim().min(1).max(64).optional(),
    actor_type: z.enum(['admin', 'user', 'system']).optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    limit: z.coerce.number().int().min(1).max(MAX_ADMIN_OPS_LIMIT).default(DEFAULT_ADMIN_OPS_LIMIT),
  })
  .strict();
export type ListAuditLogsQuery = z.output<typeof listAuditLogsQuerySchema>;

/** Body schema for moderating a flagged/visible review. */
export const moderateReviewBodySchema = z
  .object({
    decision: z.enum(['visible', 'hidden']),
    reason: z.string().trim().min(1).max(300).optional(),
  })
  .strict();
export type ModerateReviewBody = z.output<typeof moderateReviewBodySchema>;
