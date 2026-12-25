import { z } from 'zod';
import { idSchema } from '@/types/ids.js';
import { systemClock, type Clock } from '@/utils/date.js';

/** Maximum validity horizon in years for uploaded documents (guards date typos). */
export const MAX_EXPIRY_YEARS = 50;

/** Normalizes document numbers (`GJ05 2011-0012345` -> `GJ0520110012345`). */
export const documentNumberSchema = z
  .string()
  .transform((value) => value.replace(/[\s\-/.]/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{4,32}$/, 'Use 4 to 32 letters and digits'));

/** `YYYY-MM-DD`, a real calendar date after today and within `MAX_EXPIRY_YEARS` (UTC). */
export function expiryDateSchema(clock: Clock = systemClock) {
  return z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
    .refine((value) => {
      const date = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
    }, 'Not a real date')
    .refine(
      (value) => value > clock.now().toISOString().slice(0, 10),
      'The document must not be expired',
    )
    .refine(
      (value) => {
        const limit = clock.now();
        limit.setUTCFullYear(limit.getUTCFullYear() + MAX_EXPIRY_YEARS);
        return value <= limit.toISOString().slice(0, 10);
      },
      `The date is more than ${String(MAX_EXPIRY_YEARS)} years away`,
    );
}

/** Text metadata schema accompanying a multipart driver or vehicle document upload. */
export function uploadDocumentFieldsSchema(clock: Clock = systemClock) {
  return z
    .object({
      document_type_id: idSchema<'DocumentType'>(),
      document_number: documentNumberSchema.optional(),
      expiry_date: expiryDateSchema(clock).optional(),
      vehicle_class: z.string().trim().min(1).max(40).optional(),
    })
    .strict();
}

/** Optional empty body schema accepted by `POST /driver/register`. */
export const registerDriverBodySchema = z.object({}).strict().optional();

/** Query schema for listing active driver or vehicle document types. */
export const documentTypesQuerySchema = z
  .object({ applies_to: z.enum(['driver', 'vehicle']).default('driver') })
  .strict();

/** Route parameter schema for vehicle-scoped document endpoints. */
export const documentVehicleParamsSchema = z.object({ vehicleId: idSchema<'Vehicle'>() });

/** Route parameter schema for document-specific endpoints. */
export const documentParamsSchema = z.object({ documentId: idSchema<'DriverDocument'>() });

/** Body schema for saving driver-submitted OCR/extracted field corrections. */
export const documentCorrectionBodySchema = z
  .object({
    holder_name: z.string().trim().min(1).max(100).optional(),
    owner_name: z.string().trim().min(1).max(100).optional(),
    dob: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
      .optional(),
    expiry_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
      .optional(),
    plate_number: z.string().trim().min(4).max(20).optional(),
    manufacturer: z.string().trim().min(1).max(50).optional(),
    model: z.string().trim().min(1).max(50).optional(),
    document_number: z.string().trim().min(1).max(40).optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Send at least one field to correct',
  });

export type UploadDocumentFields = z.output<ReturnType<typeof uploadDocumentFieldsSchema>>;
export type DocumentTypesQuery = z.output<typeof documentTypesQuerySchema>;
export type DocumentCorrectionBody = z.output<typeof documentCorrectionBodySchema>;
