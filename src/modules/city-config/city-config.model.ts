import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { ConfigVersionStatus, Currency, VEHICLE_TYPE_CODE_PATTERN } from '../../types/enums.js';

export interface VehicleConfig {
  enabled: boolean;
  minPricePerKmPaise: number | null;
  maxPricePerKmPaise: number | null;
}

/**
 * One VERSION of a city's configuration. A version is never edited: a change is a new version, and the
 * previous one is retired. Fares and bookings record the version they used, so any past price can be
 * explained with the exact rates in force at the time.
 */
export interface CityConfig {
  cityId: Types.ObjectId;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  version: number;
  status: ConfigVersionStatus;
  currency: Currency;
  timezone: string;
  /** Commission in basis points (500 = 5%). Integer arithmetic only; see utils/money.ts. */
  commissionBasisPoints: number;
  minFarePaise: number;
  /** null means not configured yet, which is treated as "no detour allowed". */
  maxDetourMeters: number | null;
  /** Admin max route-corridor pickup radius (meters). Separate from detour policy. */
  maxPickupRadiusMeters?: number | null | undefined;
  /** Admin max route-corridor drop radius (meters). Separate from detour policy. */
  maxDropRadiusMeters?: number | null | undefined;
  vehicles: Record<string, VehicleConfig>;
  reason: string;
  effectiveFrom: Date;
  effectiveTo?: Date | undefined;
}

const nullableInteger = (min: number) => ({
  type: Number,
  default: null,
  min,
  validate: {
    validator: (value: unknown) => value === null || Number.isSafeInteger(value),
    message: '{PATH} must be an integer or null',
  },
});

function isValidVehicleConfigMap(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(([code, cfg]) => {
    if (!VEHICLE_TYPE_CODE_PATTERN.test(code)) return false;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    const item = cfg as Record<string, unknown>;
    if (typeof item['enabled'] !== 'boolean') return false;
    for (const field of ['minPricePerKmPaise', 'maxPricePerKmPaise'] as const) {
      const v = item[field];
      if (v !== null && v !== undefined && (!Number.isSafeInteger(v) || (v as number) < 1)) {
        return false;
      }
    }
    return true;
  });
}

const cityConfigSchema = createSchema(
  {
    cityId: refField('cities'),
    countryCode: { type: String, required: true },
    stateCode: { type: String, required: true },
    cityCode: { type: String, required: true },
    version: countField({ min: 1 }),
    status: enumField(ConfigVersionStatus, { default: 'active' }),
    currency: enumField(Currency),
    timezone: { type: String, required: true },
    commissionBasisPoints: countField({ min: 0 }),
    minFarePaise: paiseField(),
    maxDetourMeters: nullableInteger(0),
    maxPickupRadiusMeters: nullableInteger(100),
    maxDropRadiusMeters: nullableInteger(100),
    vehicles: {
      type: Schema.Types.Mixed,
      required: true,
      validate: {
        validator: isValidVehicleConfigMap,
        message: 'vehicles must map uppercase vehicle type codes to valid vehicle config objects',
      },
    },
    reason: { type: String, required: true, minlength: 3, maxlength: 500 },
    effectiveFrom: { type: Date, required: true },
    effectiveTo: { type: Date },
  },
  { collection: 'cityConfigs' },
);

// Everything except the lifecycle fields (status, effectiveTo) is write-once.
lockFields(cityConfigSchema, [
  'cityId',
  'countryCode',
  'stateCode',
  'cityCode',
  'version',
  'currency',
  'timezone',
  'commissionBasisPoints',
  'minFarePaise',
  'maxDetourMeters',
  'maxPickupRadiusMeters',
  'maxDropRadiusMeters',
  'vehicles',
  'reason',
  'effectiveFrom',
]);

export const CityConfigModel = defineModel<CityConfig>('CityConfig', cityConfigSchema);
