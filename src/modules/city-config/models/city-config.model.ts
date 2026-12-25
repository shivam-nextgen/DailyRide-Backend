import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '@/database/index.js';
import { ConfigVersionStatus, Currency, VEHICLE_TYPE_CODE_PATTERN } from '@/types/enums.js';

/** Per-vehicle fare band and availability settings inside a city configuration version. */
export interface VehicleConfig {
  enabled: boolean;
  minPricePerKmPaise: number | null;
  maxPricePerKmPaise: number | null;
}

/** Immutable versioned city pricing and policy document stored in `cityConfigs`. */
export interface CityConfig {
  cityId: Types.ObjectId;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  version: number;
  status: ConfigVersionStatus;
  currency: Currency;
  timezone: string;
  /** Commission in basis points (500 = 5%). Integer arithmetic only. */
  commissionBasisPoints: number;
  minFarePaise: number;
  /** `null` means not configured yet, which is treated as no detour allowed. */
  maxDetourMeters: number | null;
  /** Admin max route-corridor pickup radius in meters. */
  maxPickupRadiusMeters?: number | null | undefined;
  /** Admin max route-corridor drop radius in meters. */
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
      const val = item[field];
      if (
        val !== null &&
        val !== undefined &&
        (!Number.isSafeInteger(val) || (val as number) < 1)
      ) {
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

/** Mongoose model for versioned city configurations. */
export const CityConfigModel = defineModel<CityConfig>('CityConfig', cityConfigSchema);
