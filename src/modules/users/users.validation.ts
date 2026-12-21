import { z } from 'zod';
import { Gender, Language } from '../../types/enums.js';
import { systemClock, type Clock } from '../../utils/date.js';

/** No one in the app was born before this. It catches typos such as 0001-01-01 and 1019-05-05. */
export const EARLIEST_DOB = '1900-01-01';

/**
 * A person's name: letters of any script (Gujarati and Hindi names are expected), spaces and the usual
 * punctuation. Control characters are refused, and runs of spaces are folded into one.
 */
const nameSchema = z
  .string()
  // Checked on the raw text, before spaces are folded: a tab or a line break is an error, not a space.
  // \p{Cc} is every control character (including tab, line break and NUL); the two others are line separators.
  .refine((value) => !/[\p{Cc}\u2028\u2029]/u.test(value), 'Name has invalid characters')
  .transform((value) => value.trim().replace(/\s+/g, ' '))
  .pipe(z.string().min(1, 'Name is required').max(100, 'Name is too long'));
const emailSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.email('Enter a valid email address').max(254, 'Email is too long'));

/** `YYYY-MM-DD`, a real calendar date, between EARLIEST_DOB and today (UTC). */
export function dobSchema(clock: Clock = systemClock) {
  return z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD')
    .refine((value) => {
      const date = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
    }, 'Not a real date')
    .refine((value) => value >= EARLIEST_DOB, `Date of birth must be on or after ${EARLIEST_DOB}`)
    .refine(
      (value) => value <= clock.now().toISOString().slice(0, 10),
      'Date of birth cannot be in the future',
    );
}

/**
 * Body of PUT /users/me. Only the fields that are sent change. `null` clears an optional field (email, gender,
 * dob). The name cannot be cleared. Anything else is refused, so role, mobile number, status and ratings can
 * never be set through this endpoint.
 */
export function updateProfileBodySchema(clock: Clock = systemClock) {
  return z
    .object({
      name: nameSchema.optional(),
      email: emailSchema.nullable().optional(),
      gender: Gender.schema.nullable().optional(),
      dob: dobSchema(clock).nullable().optional(),
    })
    .strict()
    .refine((body) => Object.values(body).some((value) => value !== undefined), {
      message: 'Send at least one field to change',
    });
}

export const updateLanguageBodySchema = z.object({ language: Language.schema }).strict();

export type UpdateProfileBody = z.output<ReturnType<typeof updateProfileBodySchema>>;
export type UpdateLanguageBody = z.output<typeof updateLanguageBodySchema>;
