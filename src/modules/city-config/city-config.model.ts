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
import { ConfigVersionStatus, Currency } from '../../types/enums.js';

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
  vehicles: { BIKE: VehicleConfig; CAR: VehicleConfig };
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

const vehicleSchema = new Schema(
  {
    enabled: { type: Boolean, required: true },
    minPricePerKmPaise: nullableInteger(1),
    maxPricePerKmPaise: nullableInteger(1),
  },
  { _id: false, strict: 'throw' },
);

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
    vehicles: {
      BIKE: { type: vehicleSchema, required: true },
      CAR: { type: vehicleSchema, required: true },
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
  'vehicles',
  'reason',
  'effectiveFrom',
]);

export const CityConfigModel = defineModel<CityConfig>('CityConfig', cityConfigSchema);
