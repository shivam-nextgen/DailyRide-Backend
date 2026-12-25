import { z } from 'zod';
import { VehicleTypeCode } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { systemClock, type Clock } from '../../utils/date.js';
import { MAX_PASSENGER_SEATS_ANY_TYPE, normalizePlateNumber } from './vehicle-rules.js';

/** Oldest model year accepted. It only catches typos; a maximum vehicle age is a policy still to be decided. */
export const MIN_VEHICLE_YEAR = 1980;

/** Short plain text: trimmed, spaces folded, no control characters. */
const text = (max: number, label: string) =>
  z
    .string()
    .refine((value) => !/\p{Cc}/u.test(value), `${label} has invalid characters`)
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(1, `${label} is required`).max(max, `${label} is too long`));

export const plateNumberSchema = z.string().transform((value, ctx) => {
  const plate = normalizePlateNumber(value);
  if (!plate) {
    ctx.addIssue({
      code: 'custom',
      message: 'Enter a valid registration number, for example GJ05AB1234',
    });
    return z.NEVER;
  }
  return plate;
});

const seatsSchema = z
  .number()
  .int('Seats must be a whole number')
  .min(1, 'At least one passenger seat')
  .max(MAX_PASSENGER_SEATS_ANY_TYPE, 'Too many seats');

function yearSchema(clock: Clock) {
  return z
    .number()
    .int('The year must be a whole number')
    .min(MIN_VEHICLE_YEAR, `The year must be ${String(MIN_VEHICLE_YEAR)} or later`)
    .refine((year) => year <= clock.now().getUTCFullYear() + 1, 'The year is in the future');
}

export const fuelTypeSchema = z.enum(['petrol', 'diesel', 'cng', 'ev']);

/** Body of POST /driver/vehicles. Unknown fields (status, seats capacity, owner) are refused. */
export function createVehicleBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      vehicle_type_code: VehicleTypeCode.schema,
      make: text(50, 'Make'),
      model: text(50, 'Model'),
      color: text(30, 'Colour'),
      year: yearSchema(clock),
      fuel_type: fuelTypeSchema.optional(),
      plate_number: plateNumberSchema,
      passenger_seats: seatsSchema,
      ac_available: z.boolean().optional(),
    })
    .strict();
}

/**
 * Body of PUT /driver/vehicles/:vehicleId. Only the fields sent change. Colour, air conditioning and the default
 * vehicle can always change. The fields that describe the vehicle (make, model, year, registration number, seats)
 * only before it is in review or approved.
 */
export function updateVehicleBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      make: text(50, 'Make').optional(),
      model: text(50, 'Model').optional(),
      color: text(30, 'Colour').optional(),
      year: yearSchema(clock).optional(),
      fuel_type: fuelTypeSchema.optional(),
      plate_number: plateNumberSchema.optional(),
      passenger_seats: seatsSchema.optional(),
      ac_available: z.boolean().optional(),
      // Making a vehicle the default. Unsetting it happens by choosing another one.
      is_default: z.literal(true).optional(),
    })
    .strict()
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Send at least one field to change',
    });
}

export const vehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });

export type CreateVehicleBody = z.output<ReturnType<typeof createVehicleBodySchema>>;
export type UpdateVehicleBody = z.output<ReturnType<typeof updateVehicleBodySchema>>;
