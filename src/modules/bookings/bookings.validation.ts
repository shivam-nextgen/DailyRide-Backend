import { z } from 'zod';
import { BookingStatus } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { pageQuerySchema, type PageQuery } from '../../utils/pagination.js';

const stopSchema = z
  .object({
    address: z.string().trim().min(1, 'Address is required').max(300, 'Address is too long'),
    location: z.tuple([
      z.number().finite().min(-180).max(180),
      z.number().finite().min(-90).max(90),
    ]),
  })
  .strict();

export const createBookingQuoteBodySchema = z
  .object({
    ride_id: idSchema<'Ride'>(),
    pickup: stopSchema,
    drop: stopSchema,
    seats: z.number().int().min(1).max(8).default(1),
  })
  .strict()
  .refine(
    (body) =>
      body.pickup.location[0] !== body.drop.location[0] ||
      body.pickup.location[1] !== body.drop.location[1],
    { message: 'Pickup and drop coordinates must be different' },
  );

export const createBookingBodySchema = z
  .object({
    quote_id: idSchema<'BookingQuote'>(),
    idempotency_key: z
      .string()
      .trim()
      .min(8, 'Idempotency key must be at least 8 characters')
      .max(128, 'Idempotency key must be at most 128 characters'),
  })
  .strict();

export const bookingParamsSchema = z.object({ id: idSchema<'Booking'>() });

export const listBookingsQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({ status: BookingStatus.schema.optional() }),
);

export const rejectBookingBodySchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(3, 'Reason must be at least 3 characters')
      .max(500, 'Reason is too long')
      .optional(),
  })
  .strict();

export const verifyPickupOtpBodySchema = z
  .object({
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'OTP must be a 6-digit code'),
  })
  .strict();

export const dropBookingBodySchema = z
  .object({
    actual_distance_meters: z
      .number()
      .int('Distance must be a whole number of meters')
      .min(100)
      .max(200_000)
      .optional(),
  })
  .strict();

export type CreateBookingQuoteBody = z.output<typeof createBookingQuoteBodySchema>;
export type CreateBookingBody = z.output<typeof createBookingBodySchema>;
export type RejectBookingBody = z.output<typeof rejectBookingBodySchema>;
export type VerifyPickupOtpBody = z.output<typeof verifyPickupOtpBodySchema>;
export type DropBookingBody = z.output<typeof dropBookingBodySchema>;
export type ListBookingsQuery = PageQuery & { status?: z.output<typeof BookingStatus.schema> };
