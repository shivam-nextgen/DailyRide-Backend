import { z } from 'zod';
import { Currency, VEHICLE_TYPE_CODE_PATTERN } from '../../types/enums.js';
import { idSchema } from '../../types/ids.js';
import { pageQuerySchema } from '../../utils/pagination.js';
import { percentToBasisPoints } from '../../utils/money.js';

/**
 * Sanity ceilings. They are guard-rails against typos (50 instead of 5), not business rules, and they
 * can be raised here if the business ever needs more.
 */
export const MAX_COMMISSION_PERCENT = 50;
export const MAX_MIN_FARE_PAISE = 100_000; // 1,000 rupees
export const MAX_DETOUR_METERS = 50_000; // 50 km
export const MAX_RADIUS_METERS = 10_000; // 10 km pickup/drop corridor ceiling
export const MAX_PRICE_PER_KM_PAISE = 100_000; // 1,000 rupees per km

/**
 * IANA names with their usual capitalisation, for example `Asia/Kolkata`. Intl is used only to confirm
 * the zone exists; its own canonical form is not used because it rewrites `Asia/Kolkata` to the old
 * `Asia/Calcutta` and accepts abbreviations such as `IST` and offsets such as `+05:30`.
 */
const TIMEZONE_FORMAT = /^(UTC|[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/;

export function isTimeZone(value: string): boolean {
  if (!TIMEZONE_FORMAT.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z
  .string()
  .refine(isTimeZone, 'Must be an IANA time zone such as Asia/Kolkata');

const hasAtMostTwoDecimals = (percent: number): boolean => {
  try {
    percentToBasisPoints(percent);
    return true;
  } catch {
    return false;
  }
};

const pricePerKm = z.number().int().positive().max(MAX_PRICE_PER_KM_PAISE);

const vehicleShape = {
  enabled: z.boolean(),
  /** Admin fare band for one vehicle type, in paise per km. Both set or both null (not configured yet). */
  minPricePerKmPaise: pricePerKm.nullable(),
  maxPricePerKmPaise: pricePerKm.nullable(),
};

export const vehicleConfigSchema = z
  .object(vehicleShape)
  .strict()
  .superRefine((vehicle, ctx) => {
    const { minPricePerKmPaise: min, maxPricePerKmPaise: max } = vehicle;
    if ((min === null) !== (max === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['minPricePerKmPaise'],
        message: 'Set both ends of the fare band, or neither',
      });
    } else if (min !== null && max !== null && min > max) {
      ctx.addIssue({
        code: 'custom',
        path: ['minPricePerKmPaise'],
        message: 'The minimum price per km cannot exceed the maximum',
      });
    }
  });

/** The editable values of a city configuration, as exchanged with admins. */
export const cityConfigValuesSchema = z
  .object({
    currency: Currency.schema,
    timezone: timeZoneSchema,
    /** Platform commission as a percentage with at most two decimals, for example 5 or 7.5. */
    commissionPercent: z
      .number()
      .min(0)
      .max(MAX_COMMISSION_PERCENT)
      .refine(hasAtMostTwoDecimals, 'At most two decimal places'),
    /** Minimum fare per passenger seat, in paise. */
    minFarePaise: z.number().int().min(0).max(MAX_MIN_FARE_PAISE),
    /** Largest detour a driver may allow on a ride. null means the admin has not set it yet (no detour allowed). */
    maxDetourMeters: z.number().int().min(0).max(MAX_DETOUR_METERS).nullable(),
    /** Admin max corridor pickup radius (meters). Separate from detour limit. */
    maxPickupRadiusMeters: z.number().int().min(100).max(MAX_RADIUS_METERS).nullable().optional(),
    /** Admin max corridor drop radius (meters). Separate from detour limit. */
    maxDropRadiusMeters: z.number().int().min(100).max(MAX_RADIUS_METERS).nullable().optional(),
    vehicles: z
      .record(
        z.string().regex(VEHICLE_TYPE_CODE_PATTERN, 'Invalid vehicle type code'),
        vehicleConfigSchema,
      )
      .refine((vehicles) => Object.keys(vehicles).length > 0, 'Provide at least one vehicle type'),
  })
  .strict();

export type CityConfigValues = z.output<typeof cityConfigValuesSchema>;

const vehiclePatchSchema = z.object(vehicleShape).partial().strict();

/** A partial change. Only the fields present are changed, and `vehicles` is merged one vehicle type at a time. */
export const cityConfigPatchSchema = z
  .object({
    // Values are checked after the patch is merged into the live version, so every error has the same path.
    currency: z.string(),
    timezone: z.string(),
    commissionPercent: z.number(),
    minFarePaise: z.number(),
    maxDetourMeters: z.number().nullable(),
    maxPickupRadiusMeters: z.number().nullable(),
    maxDropRadiusMeters: z.number().nullable(),
    vehicles: z
      .record(
        z.string().regex(VEHICLE_TYPE_CODE_PATTERN, 'Invalid vehicle type code'),
        vehiclePatchSchema,
      )
      .refine((vehicles) => Object.keys(vehicles).length > 0, 'Provide at least one vehicle type'),
  })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Provide at least one value to change');

export type CityConfigPatch = z.input<typeof cityConfigPatchSchema>;

export const publishCityConfigSchema = z
  .object({
    patch: cityConfigPatchSchema,
    /** Why the change is made. Stored with the version and in the audit trail. */
    reason: z.string().trim().min(3).max(500),
    /** If given, the change is refused unless this is still the live version (protects against stale edits). */
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const createInitialConfigSchema = z
  .object({
    cityId: idSchema<'City'>(),
    /** Overrides for the defaults. Required values with no default (outside India) must be given here. */
    values: cityConfigPatchSchema.optional(),
    reason: z.string().trim().min(3).max(500).default('Initial configuration'),
  })
  .strict();

export const listVersionsSchema = pageQuerySchema.and(z.object({ cityId: idSchema<'City'>() }));

/** Applies a patch to full values and returns the result, without validating it. */
export function applyPatch(
  current: CityConfigValues,
  patch: z.output<typeof cityConfigPatchSchema>,
): unknown {
  const { vehicles, ...scalars } = patch;
  const nextVehicles: Record<string, unknown> = { ...current.vehicles };
  if (vehicles) {
    for (const [code, entry] of Object.entries(vehicles)) {
      const existing = nextVehicles[code] as Record<string, unknown> | undefined;
      nextVehicles[code] = { ...existing, ...entry };
    }
  }
  return {
    ...current,
    ...scalars,
    vehicles: nextVehicles,
  };
}
