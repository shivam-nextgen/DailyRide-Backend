import { z } from 'zod';
import { BookingMode } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { isTimeZone } from '../city-config/city-config.validation.js';
import { MAX_PASSENGER_SEATS_ANY_TYPE } from '../vehicles/vehicle-rules.js';
import { MAX_FULL_ROUTE_PRICE_PAISE, MAX_RIDE_WAYPOINTS } from './ride.validation.js';

/** Maximum inclusive span for a recurring ride schedule (90 days). */
export const MAX_RECURRING_SPAN_DAYS = 90;

const plainText = (max: number, label: string) =>
  z
    .string()
    .refine((value) => !/\p{Cc}/u.test(value), `${label} has invalid characters`)
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(1, `${label} is required`).max(max, `${label} is too long`));

const locationPointSchema = z
  .object({
    address: plainText(300, 'Address'),
    location: z.tuple([
      z.number().finite().min(-180).max(180),
      z.number().finite().min(-90).max(90),
    ]),
  })
  .strict();

const dateStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD format')
  .refine((value) => {
    const d = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
  }, 'Not a real calendar date');

export const createRecurringRideBodySchema = z
  .object({
    vehicle_id: idSchema<'Vehicle'>(),
    origin: locationPointSchema,
    destination: locationPointSchema,
    waypoints: z.array(locationPointSchema).max(MAX_RIDE_WAYPOINTS).default([]),
    days_of_week: z
      .array(z.number().int().min(0).max(6))
      .min(1, 'Select at least one day of the week')
      .max(7)
      .transform((days) => [...new Set(days)].sort((a, b) => a - b)),
    local_time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Use 24-hour HH:mm format'),
    start_date: dateStringSchema,
    end_date: dateStringSchema,
    timezone: z
      .string()
      .refine(isTimeZone, 'Must be a valid IANA time zone such as Asia/Kolkata')
      .default('Asia/Kolkata'),
    total_passenger_seats: z
      .number()
      .int('Seats must be a whole number')
      .min(1)
      .max(MAX_PASSENGER_SEATS_ANY_TYPE),
    price_per_seat_full_route_paise: z
      .number()
      .int('Price must be integer paise')
      .positive()
      .max(MAX_FULL_ROUTE_PRICE_PAISE),
    booking_mode: BookingMode.schema,
    women_only: z.boolean().default(false),
    driver_detour_limit_meters: z.number().int().min(0).max(50_000).default(0),
    rules: z.array(plainText(120, 'Rule')).max(10).default([]),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.end_date < body.start_date) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_date'],
        message: 'end_date must be on or after start_date',
      });
      return;
    }
    const startMs = Date.parse(`${body.start_date}T00:00:00.000Z`);
    const endMs = Date.parse(`${body.end_date}T00:00:00.000Z`);
    const spanDays = Math.round((endMs - startMs) / (24 * 3600_000));
    if (spanDays > MAX_RECURRING_SPAN_DAYS) {
      ctx.addIssue({
        code: 'custom',
        path: ['end_date'],
        message: `Recurring schedule cannot span more than ${String(MAX_RECURRING_SPAN_DAYS)} days`,
      });
    }
  });

export type CreateRecurringRideBody = z.output<typeof createRecurringRideBodySchema>;
