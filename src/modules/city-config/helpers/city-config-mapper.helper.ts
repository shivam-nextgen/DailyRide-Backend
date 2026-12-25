import { percentToBasisPoints } from '@/utils/money.js';
import type { CityConfigDto, StoredCityConfigRecord } from '../interfaces/city-config.interface.js';
import type { CityConfig } from '../models/city-config.model.js';
import type { CityConfigValues } from '../validations/city-config.validation.js';

function pickVehicle(vehicle: CityConfig['vehicles'][string]) {
  return {
    enabled: vehicle.enabled,
    minPricePerKmPaise: vehicle.minPricePerKmPaise ?? null,
    maxPricePerKmPaise: vehicle.maxPricePerKmPaise ?? null,
  };
}

/** Extracts editable configuration values from a persisted `CityConfig` record. */
export function toCityConfigValues(doc: CityConfig): CityConfigValues {
  const vehicles: Record<string, ReturnType<typeof pickVehicle>> = {};
  for (const [code, cfg] of Object.entries(doc.vehicles)) {
    vehicles[code] = pickVehicle(cfg);
  }
  return {
    currency: doc.currency,
    timezone: doc.timezone,
    commissionPercent: doc.commissionBasisPoints / 100,
    minFarePaise: doc.minFarePaise,
    maxDetourMeters: doc.maxDetourMeters,
    maxPickupRadiusMeters: doc.maxPickupRadiusMeters ?? null,
    maxDropRadiusMeters: doc.maxDropRadiusMeters ?? null,
    vehicles,
  };
}

/** Converts a stored city configuration record into a public `CityConfigDto`. */
export function toCityConfigDto(doc: StoredCityConfigRecord): CityConfigDto {
  const values = toCityConfigValues(doc);
  return {
    ...values,
    id: doc._id.toString(),
    cityId: doc.cityId.toString(),
    countryCode: doc.countryCode,
    stateCode: doc.stateCode,
    cityCode: doc.cityCode,
    version: doc.version,
    status: doc.status,
    commissionBasisPoints: doc.commissionBasisPoints,
    maxDetourMeters: doc.maxDetourMeters ?? null,
    effectiveMaxDetourMeters: doc.maxDetourMeters ?? 0,
    effectiveMaxPickupRadiusMeters: doc.maxPickupRadiusMeters ?? 1_000,
    effectiveMaxDropRadiusMeters: doc.maxDropRadiusMeters ?? 1_000,
    reason: doc.reason,
    effectiveFrom: doc.effectiveFrom,
    ...(doc.effectiveTo ? { effectiveTo: doc.effectiveTo } : {}),
    createdAt: doc.createdAt,
  };
}

/** Flattens nested configuration objects into dotted paths for audit logs. */
export function flattenConfigValues(value: unknown, prefix = ''): Record<string, unknown> {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).reduce<Record<string, unknown>>(
      (out, [key, inner]) => ({
        ...out,
        ...flattenConfigValues(inner, prefix ? `${prefix}.${key}` : key),
      }),
      {},
    );
  }
  return { [prefix]: value };
}

/** Computes changed dotted-path fields between two configuration snapshots. */
export function diffValues(before: CityConfigValues, after: CityConfigValues) {
  const prev = flattenConfigValues(before);
  const next = flattenConfigValues(after);
  const oldValue: Record<string, unknown> = {};
  const newValue: Record<string, unknown> = {};
  for (const path of Object.keys(next)) {
    if (prev[path] !== next[path]) {
      oldValue[path] = prev[path];
      newValue[path] = next[path];
    }
  }
  return { oldValue, newValue, changed: Object.keys(newValue).length > 0 };
}

/** Translates validated editable values into persisted integer/basis-point storage fields. */
export function storedConfigFields(values: CityConfigValues) {
  return {
    currency: values.currency,
    timezone: values.timezone,
    commissionBasisPoints: percentToBasisPoints(values.commissionPercent),
    minFarePaise: values.minFarePaise,
    maxDetourMeters: values.maxDetourMeters,
    maxPickupRadiusMeters: values.maxPickupRadiusMeters ?? null,
    maxDropRadiusMeters: values.maxDropRadiusMeters ?? null,
    vehicles: values.vehicles,
  };
}
