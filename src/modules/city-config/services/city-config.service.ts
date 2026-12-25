import { Types } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import { findCityById } from '@/modules/catalog/index.js';
import { isObjectIdString } from '@/types/ids.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput } from '@/utils/validation.js';
import { defaultCityConfigValues } from '../helpers/city-config-defaults.helper.js';
import {
  diffValues,
  flattenConfigValues,
  storedConfigFields,
  toCityConfigDto,
  toCityConfigValues,
} from '../helpers/city-config-mapper.helper.js';
import type {
  CityConfigRepository,
  CityConfigService,
} from '../interfaces/city-config.interface.js';
import { createCityConfigRepository } from '../repositories/city-config.repository.js';
import {
  applyPatch,
  cityConfigValuesSchema,
  createInitialConfigSchema,
  listVersionsSchema,
  publishCityConfigSchema,
} from '../validations/city-config.validation.js';

const conflict = (message: string): AppError => new AppError('CONFLICT', message);

const missingConfig = (): AppError =>
  new AppError(
    'NOT_FOUND',
    'This city has no configuration yet. Create the initial configuration first.',
  );

function mapStorageError(error: unknown): unknown {
  return isDuplicateKeyError(error)
    ? conflict('The configuration was changed at the same time. Reload it and try again.')
    : error;
}

/**
 * Creates the service managing versioned, immutable per-city pricing, detour,
 * and vehicle availability configurations.
 */
export function createCityConfigService(
  repository: CityConfigRepository = createCityConfigRepository(),
): CityConfigService {
  return {
    async getActiveCityConfig(cityId) {
      if (!isObjectIdString(cityId)) throw missingConfig();
      const doc = await repository.findActiveByCityId(cityId);
      if (!doc) throw missingConfig();
      return toCityConfigDto(doc);
    },

    async getCityConfigVersion(cityId, version) {
      if (!isObjectIdString(cityId) || !Number.isInteger(version)) throw missingConfig();
      const doc = await repository.findVersion(cityId, version);
      if (!doc) throw new AppError('NOT_FOUND', 'Configuration version not found');
      return toCityConfigDto(doc);
    },

    async listCityConfigVersions(query) {
      const { cityId, ...page } = parseInput(listVersionsSchema, query);
      const { docs, total } = await repository.listVersions(
        cityId,
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(docs.map(toCityConfigDto), buildPageMeta(page, total));
    },

    async createInitialCityConfig(input) {
      const { cityId, values, reason } = parseInput(createInitialConfigSchema, input);

      const city = await findCityById(cityId);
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
        return await repository.runInTransaction(async (session) => {
          if (await repository.existsForCity(cityId, session)) {
            throw conflict(
              'This city already has a configuration. Publish a new version to change it.',
            );
          }
          const created = await repository.createVersion(
            {
              cityId: new Types.ObjectId(city.id),
              countryCode: city.countryCode,
              stateCode: city.stateCode,
              cityCode: city.cityCode,
              version: 1,
              status: 'active',
              ...storedConfigFields(merged),
              reason,
              effectiveFrom: new Date(),
            },
            session,
          );

          await recordAudit(
            {
              action: 'city_config.created',
              entity: 'city_config',
              entityId: created._id.toString(),
              newValue: {
                city: `${city.countryCode}-${city.stateCode}-${city.cityCode}`,
                version: 1,
                reason,
                ...flattenConfigValues(merged),
              },
            },
            { session },
          );
          return toCityConfigDto(created);
        });
      } catch (error) {
        throw mapStorageError(error);
      }
    },

    async publishCityConfig(cityId, input) {
      const { patch, reason, expectedVersion } = parseInput(publishCityConfigSchema, input);
      if (!isObjectIdString(cityId)) throw missingConfig();

      try {
        return await repository.runInTransaction(async (session) => {
          const current = await repository.findActiveByCityId(cityId, session);
          if (!current) throw missingConfig();
          if (expectedVersion !== undefined && expectedVersion !== current.version) {
            throw conflict(
              `The live version is ${String(current.version)}, not ${String(expectedVersion)}. Reload and try again.`,
            );
          }

          const before = toCityConfigValues(current);
          const after = parseInput(cityConfigValuesSchema, applyPatch(before, patch));
          const { oldValue, newValue, changed } = diffValues(before, after);
          if (!changed) return { config: toCityConfigDto(current), changed: false };

          const now = new Date();
          await repository.retireVersion(current._id, now, session);
          const created = await repository.createVersion(
            {
              cityId: current.cityId,
              countryCode: current.countryCode,
              stateCode: current.stateCode,
              cityCode: current.cityCode,
              version: current.version + 1,
              status: 'active',
              ...storedConfigFields(after),
              reason,
              effectiveFrom: now,
            },
            session,
          );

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
          return { config: toCityConfigDto(created), changed: true };
        });
      } catch (error) {
        throw mapStorageError(error);
      }
    },
  };
}

const defaultCityConfigService = createCityConfigService();

/** Returns the active configuration for a city or throws `NOT_FOUND` (pricing fails closed). */
export const getActiveCityConfig = (cityId: string) =>
  defaultCityConfigService.getActiveCityConfig(cityId);

/** Returns a specific active or retired version of a city configuration. */
export const getCityConfigVersion = (cityId: string, version: number) =>
  defaultCityConfigService.getCityConfigVersion(cityId, version);

/** Lists version history for a city configuration, newest version first. */
export const listCityConfigVersions = (query: unknown) =>
  defaultCityConfigService.listCityConfigVersions(query);

/** Creates version 1 of a city's configuration from defaults plus optional overrides. */
export const createInitialCityConfig = (input: unknown) =>
  defaultCityConfigService.createInitialCityConfig(input);

/** Atomically retires the active city configuration version and publishes `version + 1`. */
export const publishCityConfig = (cityId: string, input: unknown) =>
  defaultCityConfigService.publishCityConfig(cityId, input);

export { diffValues };
