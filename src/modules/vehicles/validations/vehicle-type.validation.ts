import { z } from 'zod';
import { VEHICLE_TYPE_CODE_PATTERN } from '@/types/enums.js';
import { MAX_PASSENGER_SEATS_ANY_TYPE } from '../helpers/vehicle-rules.helper.js';

/** Maximum length for admin audit reason notes on vehicle-type updates. */
export const MAX_VEHICLE_TYPE_REASON_LENGTH = 300;
const DOC_CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,49}$/;

const vehicleTypeCodeInputSchema = z
  .string()
  .trim()
  .transform((value) => value.toUpperCase())
  .pipe(
    z
      .string()
      .regex(
        VEHICLE_TYPE_CODE_PATTERN,
        'Use uppercase letters, digits and underscores (2-24 chars), starting with a letter',
      ),
  );

const docCodeListSchema = z
  .array(
    z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(DOC_CODE_PATTERN, 'Invalid document type code')),
  )
  .max(20)
  .transform((codes) => [...new Set(codes)]);

/** Route parameter schema for `:code` admin vehicle-type endpoints. */
export const vehicleTypeCodeParamsSchema = z.object({
  code: vehicleTypeCodeInputSchema,
});

/** Request body schema for creating a new master vehicle type via Admin. */
export const createVehicleTypeSchema = z
  .object({
    code: vehicleTypeCodeInputSchema,
    name: z.string().trim().min(1, 'Name is required').max(50, 'Name is too long'),
    default_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).default(1),
    max_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE),
    required_doc_codes: docCodeListSchema.default([]),
    optional_doc_codes: docCodeListSchema.default([]),
    is_active: z.boolean().default(false),
    sort_order: z.number().int().min(0).max(1000).default(0),
    reason: z.string().trim().min(1).max(MAX_VEHICLE_TYPE_REASON_LENGTH),
  })
  .strict();

/** Request body schema for updating master vehicle-type configuration via Admin. */
export const updateVehicleTypeConfigSchema = z
  .object({
    name: z.string().trim().min(1).max(50).optional(),
    max_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).optional(),
    default_passenger_seats: z.number().int().min(1).max(MAX_PASSENGER_SEATS_ANY_TYPE).optional(),
    required_doc_codes: docCodeListSchema.optional(),
    optional_doc_codes: docCodeListSchema.optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(1000).optional(),
    reason: z.string().trim().min(1).max(MAX_VEHICLE_TYPE_REASON_LENGTH),
  })
  .strict()
  .refine(
    (body) => {
      const { reason: _reason, ...rest } = body;
      return Object.values(rest).some((value) => value !== undefined);
    },
    { message: 'Send at least one field to update' },
  );

export type CreateVehicleTypeInput = z.output<typeof createVehicleTypeSchema>;
export type UpdateVehicleTypeConfigInput = z.output<typeof updateVehicleTypeConfigSchema>;
