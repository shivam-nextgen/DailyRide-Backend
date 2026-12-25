import { z } from 'zod';
import { MAX_PASSENGER_SEATS_ANY_TYPE } from '@/modules/vehicles/vehicle-rules.js';
import { BookingMode, RideStatus, VehicleTypeCode } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { systemClock, type Clock } from '@/utils/date.js';
import { pageQuerySchema, type PageQuery } from '@/utils/pagination.js';
import { lngLatSchema, plainTextSchema } from '@/utils/validation.js';

export { lngLatSchema };

/** Minimum lead time before a driver can schedule a ride (prevents publishing in the past). */
export const MIN_DEPARTURE_LEAD_MINUTES = 10;
/** Maximum days into the future a single ride can be published. */
export const MAX_DEPARTURE_ADVANCE_DAYS = 30;
/** Guard-rail ceiling for full-route per-seat price (Rs 10,000 = 1,000,000 paise). */
export const MAX_FULL_ROUTE_PRICE_PAISE = 1_000_000;
/** Maximum intermediate stops allowed when publishing a ride. */
export const MAX_RIDE_WAYPOINTS = 5;

/** Normalizes non-control single-line text input within `max` characters. */
export const ridePlainTextSchema = plainTextSchema;

/** Address + `[lng, lat]` point schema shared by ride and recurring ride validation. */
export const locationPointSchema = z
  .object({
    address: ridePlainTextSchema(300, 'Address'),
    location: lngLatSchema,
  })
  .strict();

/** Builds the request body schema for publishing a single ride relative to `clock`. */
export function createRideBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      vehicle_id: idSchema<'Vehicle'>(),
      origin: locationPointSchema,
      destination: locationPointSchema,
      waypoints: z.array(locationPointSchema).max(MAX_RIDE_WAYPOINTS).default([]),
      departure_at: z.iso
        .datetime({ offset: true })
        .transform((value) => new Date(value))
        .refine(
          (date) => {
            const minAllowed = clock.now().getTime() + MIN_DEPARTURE_LEAD_MINUTES * 60_000;
            return date.getTime() >= minAllowed;
          },
          `Departure must be at least ${String(MIN_DEPARTURE_LEAD_MINUTES)} minutes in the future`,
        )
        .refine(
          (date) => {
            const maxAllowed = clock.now().getTime() + MAX_DEPARTURE_ADVANCE_DAYS * 24 * 3600_000;
            return date.getTime() <= maxAllowed;
          },
          `Departure cannot be more than ${String(MAX_DEPARTURE_ADVANCE_DAYS)} days ahead`,
        ),
      total_passenger_seats: z
        .number()
        .int('Seats must be a whole number')
        .min(1, 'At least one passenger seat is required')
        .max(MAX_PASSENGER_SEATS_ANY_TYPE, 'Too many passenger seats'),
      price_per_seat_full_route_paise: z
        .number()
        .int('Price must be integer paise')
        .positive('Price must be greater than zero')
        .max(MAX_FULL_ROUTE_PRICE_PAISE, 'Price exceeds allowed ceiling'),
      booking_mode: BookingMode.schema,
      women_only: z.boolean().default(false),
      driver_detour_limit_meters: z
        .number()
        .int('Detour limit must be a whole number of meters')
        .min(0, 'Detour limit cannot be negative')
        .max(50_000, 'Detour limit exceeds allowed ceiling')
        .default(0),
      pickup_radius_meters: z
        .number()
        .int('Pickup radius must be a whole number of meters')
        .min(100, 'Pickup radius must be at least 100 meters')
        .max(10_000, 'Pickup radius exceeds allowed ceiling')
        .optional(),
      drop_radius_meters: z
        .number()
        .int('Drop radius must be a whole number of meters')
        .min(100, 'Drop radius must be at least 100 meters')
        .max(10_000, 'Drop radius exceeds allowed ceiling')
        .optional(),
      rules: z.array(ridePlainTextSchema(120, 'Rule')).max(10).default([]),
    })
    .strict();
}

/** Route parameter schema for `:rideId` endpoints. */
export const rideParamsSchema = z.object({ rideId: idSchema<'Ride'>() });

/** Query schema for listing driver-owned rides. */
export const listDriverRidesQuerySchema = z.intersection(
  pageQuerySchema,
  z.object({ status: RideStatus.schema.optional() }),
);

/**
 * Editable fields of an already-published ride (`scheduled` or `paused`). Route geometry, vehicle,
 * city and pricing snapshot cannot be mutated silently here.
 */
export function updateRideBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      departure_at: z.iso
        .datetime({ offset: true })
        .transform((value) => new Date(value))
        .refine(
          (date) => {
            const minAllowed = clock.now().getTime() + MIN_DEPARTURE_LEAD_MINUTES * 60_000;
            return date.getTime() >= minAllowed;
          },
          `Departure must be at least ${String(MIN_DEPARTURE_LEAD_MINUTES)} minutes in the future`,
        )
        .refine(
          (date) => {
            const maxAllowed = clock.now().getTime() + MAX_DEPARTURE_ADVANCE_DAYS * 24 * 3600_000;
            return date.getTime() <= maxAllowed;
          },
          `Departure cannot be more than ${String(MAX_DEPARTURE_ADVANCE_DAYS)} days ahead`,
        )
        .optional(),
      price_per_seat_full_route_paise: z
        .number()
        .int('Price must be integer paise')
        .positive('Price must be greater than zero')
        .max(MAX_FULL_ROUTE_PRICE_PAISE, 'Price exceeds allowed ceiling')
        .optional(),
      booking_mode: BookingMode.schema.optional(),
      women_only: z.boolean().optional(),
      driver_detour_limit_meters: z
        .number()
        .int('Detour limit must be a whole number of meters')
        .min(0, 'Detour limit cannot be negative')
        .max(50_000, 'Detour limit exceeds allowed ceiling')
        .optional(),
      pickup_radius_meters: z
        .number()
        .int('Pickup radius must be a whole number of meters')
        .min(100, 'Pickup radius must be at least 100 meters')
        .max(10_000, 'Pickup radius exceeds allowed ceiling')
        .optional(),
      drop_radius_meters: z
        .number()
        .int('Drop radius must be a whole number of meters')
        .min(100, 'Drop radius must be at least 100 meters')
        .max(10_000, 'Drop radius exceeds allowed ceiling')
        .optional(),
      rules: z.array(ridePlainTextSchema(120, 'Rule')).max(10).optional(),
    })
    .strict()
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Send at least one field to update',
    });
}

/** Body schema for cancelling a ride or driver booking with an audit reason. */
export const cancelRideBodySchema = z
  .object({
    reason: ridePlainTextSchema(500, 'Cancellation reason').pipe(
      z.string().min(3, 'Provide a cancellation reason of at least 3 characters'),
    ),
  })
  .strict();

/** Body schema for passenger ride corridor search. */
export const searchRidesBodySchema = z
  .object({
    pickup: lngLatSchema,
    drop: lngLatSchema,
    departure_at: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
    seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).default(1),
    vehicle_types: z.array(VehicleTypeCode.schema).min(1).max(20).optional(),
    window_minutes: z.number().int().min(5).max(240).optional(),
    match_radius_meters: z.number().int().min(100).max(10_000).optional(),
    page: z.number().int().min(1).max(5).default(1),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict()
  .refine((body) => body.pickup[0] !== body.drop[0] || body.pickup[1] !== body.drop[1], {
    message: 'Pickup and drop coordinates must be different',
  });

export type CreateRideBody = z.output<ReturnType<typeof createRideBodySchema>>;
export type UpdateRideBody = z.output<ReturnType<typeof updateRideBodySchema>>;
export type CancelRideBody = z.output<typeof cancelRideBodySchema>;
export type SearchRidesBody = z.output<typeof searchRidesBodySchema>;
export type ListDriverRidesQuery = PageQuery & { status?: z.output<typeof RideStatus.schema> };
