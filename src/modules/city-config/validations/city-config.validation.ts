import { z } from 'zod';
import { Currency, VEHICLE_TYPE_CODE_PATTERN } from '@/types/enums.js';
import { idSchema } from '@/types/ids.js';
import { percentToBasisPoints } from '@/utils/money.js';
import { pageQuerySchema } from '@/utils/pagination.js';

/** Maximum configurable platform commission percentage. */
export const MAX_COMMISSION_PERCENT = 50;
/** Maximum configurable minimum fare per seat (paise). */
export const MAX_MIN_FARE_PAISE = 100_000;
/** Maximum configurable driver detour tolerance (meters). */
export const MAX_DETOUR_METERS = 50_000;
/** Maximum configurable pickup/drop route-corridor radius (meters). */
export const MAX_RADIUS_METERS = 10_000;
/** Maximum configurable fare cap per kilometer (paise). */
export const MAX_PRICE_PER_KM_PAISE = 100_000;

const TIMEZONE_FORMAT = /^(UTC|[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2})$/;

/** Checks whether `value` is a canonical IANA time zone name (e.g. `Asia/Kolkata`). */
export function isTimeZone(value: string): boolean {
  if (!TIMEZONE_FORMAT.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Validates an IANA time zone name string. */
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
  minPricePerKmPaise: pricePerKm.nullable(),
  maxPricePerKmPaise: pricePerKm.nullable(),
};

/** Validates vehicle availability and fare-band configuration for a vehicle type. */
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

/** Complete editable city configuration values exchanged with admins. */
export const cityConfigValuesSchema = z
  .object({
    currency: Currency.schema,
    timezone: timeZoneSchema,
    commissionPercent: z
      .number()
      .min(0)
      .max(MAX_COMMISSION_PERCENT)
      .refine(hasAtMostTwoDecimals, 'At most two decimal places'),
    minFarePaise: z.number().int().min(0).max(MAX_MIN_FARE_PAISE),
    maxDetourMeters: z.number().int().min(0).max(MAX_DETOUR_METERS).nullable(),
    maxPickupRadiusMeters: z.number().int().min(100).max(MAX_RADIUS_METERS).nullable().optional(),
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

/** Partial patch schema merged against the current active configuration version. */
export const cityConfigPatchSchema = z
  .object({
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

/** Request body schema for publishing a new city configuration version. */
export const publishCityConfigSchema = z
  .object({
    patch: cityConfigPatchSchema,
    reason: z.string().trim().min(3).max(500),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

/** Request schema for initializing version 1 of a city's configuration. */
export const createInitialConfigSchema = z
  .object({
    cityId: idSchema<'City'>(),
    values: cityConfigPatchSchema.optional(),
    reason: z.string().trim().min(3).max(500).default('Initial configuration'),
  })
  .strict();

/** Paginated list query schema for city configuration history. */
export const listVersionsSchema = pageQuerySchema.and(z.object({ cityId: idSchema<'City'>() }));

/** Merges a partial configuration patch onto full configuration values before schema validation. */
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
