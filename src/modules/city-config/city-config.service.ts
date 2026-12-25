import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import { isObjectIdString } from '../../types/ids.js';
import { percentToBasisPoints } from '../../utils/money.js';
import { buildPageMeta, paginated, toSkipLimit, type PageMeta } from '../../utils/pagination.js';
import { parseInput } from '../../utils/validation.js';
import { recordAudit } from '../audit/audit.service.js';
import { CityModel } from '../catalog/catalog.model.js';
import { defaultCityConfigValues } from './city-config.defaults.js';
import { CityConfigModel, type CityConfig } from './city-config.model.js';
import {
  applyPatch,
  cityConfigValuesSchema,
  createInitialConfigSchema,
  listVersionsSchema,
  publishCityConfigSchema,
  type CityConfigValues,
} from './city-config.validation.js';

/**
 * City configuration: currency, time zone, vehicle availability, commission, minimum fare, detour limit
 * and fare bands, per city and versioned.
 *
 * All of these values live in the database. Code that prices a ride or checks a limit must call
 * `getActiveCityConfig(cityId)` and use what it returns, never a constant, so an admin can change a value
 * (for example the commission) without a deployment. Defaults exist only to fill in the first version.
 *
 * Changing a value publishes a new version: the old one is retired in the same transaction, so there is
 * always exactly one live version. Versions are never edited, which lets a fare or booking say precisely
 * which rates it used (`id` and `version`).
 *
 * Every write records an audit entry in the same transaction and needs an audit actor. Callers check the
 * `settings.manage` permission.
 */

const DUPLICATE_KEY = 11000;

export interface CityConfigDto extends CityConfigValues {
  id: string;
  cityId: string;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  version: number;
  status: CityConfig['status'];
  commissionBasisPoints: number;
  /** The detour limit to enforce: the configured value, or 0 while it is still unset. */
  effectiveMaxDetourMeters: number;
  /** Corridor pickup radius cap to enforce (defaults to 1000m when unset). */
  effectiveMaxPickupRadiusMeters?: number | undefined;
  /** Corridor drop radius cap to enforce (defaults to 1000m when unset). */
  effectiveMaxDropRadiusMeters?: number | undefined;
  reason: string;
  effectiveFrom: Date;
  effectiveTo?: Date | undefined;
  createdAt: Date;
}

const conflict = (message: string): AppError => new AppError('CONFLICT', message);

type StoredConfig = CityConfig & { _id: { toString(): string }; createdAt: Date };

function toValues(doc: CityConfig): CityConfigValues {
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

function pickVehicle(vehicle: CityConfig['vehicles'][string]) {
  return {
    enabled: vehicle.enabled,
    minPricePerKmPaise: vehicle.minPricePerKmPaise ?? null,
    maxPricePerKmPaise: vehicle.maxPricePerKmPaise ?? null,
  };
}

function toDto(raw: object): CityConfigDto {
  const doc = raw as StoredConfig;
  const values = toValues(doc);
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

/** `{ 'vehicles.CAR.enabled': true, ... }` so two configurations can be compared field by field. */
function flatten(value: unknown, prefix = ''): Record<string, unknown> {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).reduce<Record<string, unknown>>(
      (out, [key, inner]) => ({ ...out, ...flatten(inner, prefix ? `${prefix}.${key}` : key) }),
      {},
    );
  }
  return { [prefix]: value };
}

export function diffValues(before: CityConfigValues, after: CityConfigValues) {
  const a = flatten(before);
  const b = flatten(after);
  const oldValue: Record<string, unknown> = {};
  const newValue: Record<string, unknown> = {};
  for (const path of Object.keys(b)) {
    if (a[path] !== b[path]) {
      oldValue[path] = a[path];
      newValue[path] = b[path];
    }
  }
  return { oldValue, newValue, changed: Object.keys(newValue).length > 0 };
}

function storedFields(values: CityConfigValues) {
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

function mapStorageError(error: unknown): unknown {
  return (error as { code?: number }).code === DUPLICATE_KEY
    ? conflict('The configuration was changed at the same time. Reload it and try again.')
    : error;
}

const missingConfig = (): AppError =>
  new AppError(
    'NOT_FOUND',
    'This city has no configuration yet. Create the initial configuration first.',
  );

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

/**
 * The live configuration of a city. Throws NOT_FOUND when the city has none, which makes pricing fail
 * closed: a city without configuration cannot quote fares.
 */
export async function getActiveCityConfig(cityId: string): Promise<CityConfigDto> {
  if (!isObjectIdString(cityId)) throw missingConfig();
  const doc = await CityConfigModel.findOne({ cityId, status: 'active' }).lean();
  if (!doc) throw missingConfig();
  return toDto(doc);
}

/** A specific version, live or retired, for reproducing an earlier price. */
export async function getCityConfigVersion(
  cityId: string,
  version: number,
): Promise<CityConfigDto> {
  if (!isObjectIdString(cityId) || !Number.isInteger(version)) throw missingConfig();
  const doc = await CityConfigModel.findOne({ cityId, version }).lean();
  if (!doc) throw new AppError('NOT_FOUND', 'Configuration version not found');
  return toDto(doc);
}

/** History of a city's configuration, newest version first. */
export async function listCityConfigVersions(
  query: unknown,
): Promise<{ items: CityConfigDto[]; pagination: PageMeta }> {
  const { cityId, ...page } = parseInput(listVersionsSchema, query);
  const [docs, total] = await Promise.all([
    CityConfigModel.find({ cityId })
      .sort({ version: -1 })
      .skip(toSkipLimit(page).skip)
      .limit(page.limit)
      .lean(),
    CityConfigModel.countDocuments({ cityId }),
  ]);
  return paginated(
    docs.map((doc) => toDto(doc)),
    buildPageMeta(page, total),
  ) as {
    items: CityConfigDto[];
    pagination: PageMeta;
  };
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

/**
 * Creates version 1 of a city's configuration from the defaults, with optional overrides. Fails if the
 * city already has a configuration (use publishCityConfig to change it).
 */
export async function createInitialCityConfig(input: unknown): Promise<CityConfigDto> {
  const { cityId, values, reason } = parseInput(createInitialConfigSchema, input);

  const city = await CityModel.findById(cityId).lean();
  if (!city) {
    throw new AppError('VALIDATION_ERROR', 'Unknown city', {
      errors: [{ path: 'cityId', message: 'Unknown city' }],
    });
  }

  const merged = parseInput(
    cityConfigValuesSchema,
    applyPatch(defaultCityConfigValues(city.countryCode), values ?? {}),
  );

  try {
    return await inTransaction(async (session) => {
      if (await CityConfigModel.exists({ cityId }).session(session)) {
        throw conflict(
          'This city already has a configuration. Publish a new version to change it.',
        );
      }
      const now = new Date();
      const [created] = await CityConfigModel.create(
        [
          {
            cityId: city._id,
            countryCode: city.countryCode,
            stateCode: city.stateCode,
            cityCode: city.cityCode,
            version: 1,
            status: 'active',
            ...storedFields(merged),
            reason,
            effectiveFrom: now,
          },
        ],
        { session },
      );
      if (!created) throw new Error('City configuration was not created');

      await recordAudit(
        {
          action: 'city_config.created',
          entity: 'city_config',
          entityId: created._id.toString(),
          newValue: {
            city: `${city.countryCode}-${city.stateCode}-${city.cityCode}`,
            version: 1,
            reason,
            ...flatten(merged),
          },
        },
        { session },
      );
      return toDto(created.toObject());
    });
  } catch (error) {
    throw mapStorageError(error);
  }
}

export interface PublishResult {
  config: CityConfigDto;
  /** False when the patch changed nothing, in which case no new version was created. */
  changed: boolean;
}

/**
 * Changes some values of a city's configuration by publishing a new version. The patch is merged into
 * the live version, the result is validated as a whole, and the old version is retired in the same
 * transaction. Asking for values that are already in force creates nothing.
 */
export async function publishCityConfig(cityId: string, input: unknown): Promise<PublishResult> {
  const { patch, reason, expectedVersion } = parseInput(publishCityConfigSchema, input);
  if (!isObjectIdString(cityId)) throw missingConfig();

  try {
    return await inTransaction(async (session) => {
      const current = await CityConfigModel.findOne({ cityId, status: 'active' })
        .session(session)
        .lean();
      if (!current) throw missingConfig();
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw conflict(
          `The live version is ${String(current.version)}, not ${String(expectedVersion)}. Reload and try again.`,
        );
      }

      const before = toValues(current);
      const after = parseInput(cityConfigValuesSchema, applyPatch(before, patch));
      const { oldValue, newValue, changed } = diffValues(before, after);
      if (!changed) return { config: toDto(current), changed: false };

      const now = new Date();
      await CityConfigModel.updateOne(
        { _id: current._id, status: 'active' },
        { $set: { status: 'retired', effectiveTo: now } },
        { session },
      );
      const [created] = await CityConfigModel.create(
        [
          {
            cityId: current.cityId,
            countryCode: current.countryCode,
            stateCode: current.stateCode,
            cityCode: current.cityCode,
            version: current.version + 1,
            status: 'active',
            ...storedFields(after),
            reason,
            effectiveFrom: now,
          },
        ],
        { session },
      );
      if (!created) throw new Error('City configuration was not created');

      await recordAudit(
        {
          action: 'city_config.published',
          entity: 'city_config',
          entityId: created._id.toString(),
          oldValue: { version: current.version, ...oldValue },
          newValue: { version: current.version + 1, reason, ...newValue },
        },
        { session },
      );
      return { config: toDto(created.toObject()), changed: true };
    });
  } catch (error) {
    throw mapStorageError(error);
  }
}
