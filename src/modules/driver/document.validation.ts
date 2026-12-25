import { z } from 'zod';
import { idSchema } from '../../types/ids.js';
import { systemClock, type Clock } from '../../utils/date.js';

/** The most a document can stay valid. It catches typos such as the year 3024. */
export const MAX_EXPIRY_YEARS = 50;

/**
 * A document number as people write it (`GJ05 2011-0012345`) becomes upper case letters and digits only, so the
 * same number always looks the same. 4 to 32 characters.
 */
export const documentNumberSchema = z
  .string()
  .transform((value) => value.replace(/[\s\-/.]/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{4,32}$/, 'Use 4 to 32 letters and digits'));

/** `YYYY-MM-DD`, a real calendar date, after today and within MAX_EXPIRY_YEARS (UTC). */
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

/**
 * The text fields of an upload (the files are checked separately). Unknown fields are refused, so nothing
 * such as a status or an owner can be sent along.
 */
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

export type UploadDocumentFields = z.output<ReturnType<typeof uploadDocumentFieldsSchema>>;
