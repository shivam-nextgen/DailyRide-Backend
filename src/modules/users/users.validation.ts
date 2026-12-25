import { z } from 'zod';
import { AppError } from '../../errors/app-error.js';
import { Gender, Language, type UserRole } from '../../types/enums.js';
import { fullYearsBetween, systemClock, type Clock } from '../../utils/date.js';

/** No one in the app was born before this. It catches typos such as 0001-01-01 and 1019-05-05. */
export const EARLIEST_DOB = '1900-01-01';
/** Minimum allowed age for passengers on profile update (`PUT /users/me`). */
export const MIN_PASSENGER_AGE = 14;
/** Minimum allowed age for drivers (Indian driving licences start at 18). */
export const MIN_DRIVER_AGE = 18;

export function minAgeForRole(role: UserRole): number {
  return role === 'driver' ? MIN_DRIVER_AGE : MIN_PASSENGER_AGE;
}

/**
 * Enforces role-specific minimum age against the server's authoritative account role (`driver`: 18+,
 * `passenger`: 14+). Never trust a client-supplied role from the request body.
 */
export function assertDobMeetsRoleAge(dob: string, role: UserRole, now: Date): void {
  const minAge = minAgeForRole(role);
  const age = fullYearsBetween(new Date(`${dob}T00:00:00.000Z`), now);
  if (age < minAge) {
    const label = role === 'driver' ? 'Drivers' : 'Passengers';
    const message = `${label} must be at least ${String(minAge)} years old`;
    throw new AppError('VALIDATION_ERROR', message, {
      errors: [{ path: 'dob', message }],
    });
  }
}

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

const addressSchema = z
  .string()
  .trim()
  .min(3, 'Address must be at least 3 characters')
  .max(300, 'Address is too long');
const citySchema = z
  .string()
  .trim()
  .min(2, 'City must be at least 2 characters')
  .max(100, 'City is too long');
const pincodeSchema = z.string().trim().regex(/^\d{6}$/, 'Enter a valid 6-digit pincode');
const emergencyContactSchema = z
  .string()
  .trim()
  .regex(/^\+91[6-9]\d{9}$/, 'Use E.164 format, for example +919876543210');

/** Strict field schema for PUT /users/me (shared by JSON and multipart requests). */
export function updateProfileFieldsSchema(clock: Clock = systemClock) {
  return z
    .object({
      name: nameSchema.optional(),
      email: emailSchema.nullable().optional(),
      gender: Gender.schema.nullable().optional(),
      dob: dobSchema(clock).nullable().optional(),
      address: addressSchema.nullable().optional(),
      city: citySchema.nullable().optional(),
      pincode: pincodeSchema.nullable().optional(),
      emergency_contact: emergencyContactSchema.nullable().optional(),
    })
    .strict();
}

/**
 * Body of PUT /users/me. Only the fields that are sent change. `null` clears an optional field (email, gender,
 * dob). The name cannot be cleared. Anything else is refused, so role, mobile number, status and ratings can
 * never be set through this endpoint.
 */
export function updateProfileBodySchema(clock: Clock = systemClock) {
  return updateProfileFieldsSchema(clock).refine(
    (body) => Object.values(body).some((value) => value !== undefined),
    {
      message: 'Send at least one field to change',
    },
  );
}

export const updateLanguageBodySchema = z.object({ language: Language.schema }).strict();

export type UpdateProfileBody = z.output<ReturnType<typeof updateProfileBodySchema>>;
export type UpdateLanguageBody = z.output<typeof updateLanguageBodySchema>;
