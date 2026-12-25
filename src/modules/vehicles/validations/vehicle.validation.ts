import { z } from 'zod';
import { VehicleTypeCode } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { systemClock, type Clock } from '@/utils/date.js';
import { plainTextSchema } from '@/utils/validation.js';
import {
  MAX_PASSENGER_SEATS_ANY_TYPE,
  normalizePlateNumber,
} from '../helpers/vehicle-rules.helper.js';

/** Oldest vehicle model year accepted by registration validation. */
export const MIN_VEHICLE_YEAR = 1980;

/** Indian vehicle registration number schema accepting formatting variants and normalizing. */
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

/** Supported vehicle fuel category enum schema. */
export const fuelTypeSchema = z.enum(['petrol', 'diesel', 'cng', 'ev']);

/** Request body schema for `POST /driver/vehicles`. */
export function createVehicleBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      vehicle_type_code: VehicleTypeCode.schema,
      make: plainTextSchema(50, 'Make'),
      model: plainTextSchema(50, 'Model'),
      color: plainTextSchema(30, 'Colour'),
      year: yearSchema(clock),
      fuel_type: fuelTypeSchema.optional(),
      plate_number: plateNumberSchema,
      passenger_seats: seatsSchema,
      ac_available: z.boolean().optional(),
    })
    .strict();
}

/** Request body schema for `PUT /driver/vehicles/:vehicleId`. */
export function updateVehicleBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      make: plainTextSchema(50, 'Make').optional(),
      model: plainTextSchema(50, 'Model').optional(),
      color: plainTextSchema(30, 'Colour').optional(),
      year: yearSchema(clock).optional(),
      fuel_type: fuelTypeSchema.optional(),
      plate_number: plateNumberSchema.optional(),
      passenger_seats: seatsSchema.optional(),
      ac_available: z.boolean().optional(),
      is_default: z.literal(true).optional(),
    })
    .strict()
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Send at least one field to change',
    });
}

/** Route parameter schema for `:vehicleId` vehicle endpoints. */
export const vehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });

export type CreateVehicleBody = z.output<ReturnType<typeof createVehicleBodySchema>>;
export type UpdateVehicleBody = z.output<ReturnType<typeof updateVehicleBodySchema>>;
