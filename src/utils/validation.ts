import { z } from 'zod';
import { AppError } from '@/errors/app-error.js';

/** Normalizes non-control single-line text input within `[minLength, maxLength]` characters. */
export const plainTextSchema = (maxLength: number, label: string, minLength = 1) =>
  z
    .string()
    .refine((value) => !/\p{Cc}/u.test(value), `${label} has invalid characters`)
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(minLength, `${label} is required`).max(maxLength, `${label} is too long`));

/** GeoJSON coordinate tuple `[longitude, latitude]` Zod schema. */
export const lngLatSchema = z.tuple([
  z.number().finite().min(-180).max(180),
  z.number().finite().min(-90).max(90),
]);

/** Parses untrusted input with a Zod schema, throwing a 422 VALIDATION_ERROR with per-field details. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError('VALIDATION_ERROR', 'Validation failed', {
      errors: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }
  return result.data;
}

/** Escapes regex metacharacters so user-supplied search terms never trigger ReDoS or pattern injection. */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Validates and trims an idempotency key within `[minLength, 128]` characters. */
export function assertIdempotencyKey(raw: string, minLength = 1): string {
  const key = raw.trim();
  if (key.length < minLength || key.length > 128) {
    throw new AppError(
      'VALIDATION_ERROR',
      `idempotencyKey must be between ${String(minLength)} and 128 characters`,
    );
  }
  return key;
}
