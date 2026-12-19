import type { z } from 'zod';
import { AppError } from '../errors/app-error.js';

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
