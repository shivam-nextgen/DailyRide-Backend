import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/index.js';
import type { Language } from '@/types/enums.js';
import { isObjectIdString } from '@/types/ids.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput as parse } from '@/utils/validation.js';
import type { CatalogRepository, CatalogService } from '../interfaces/catalog.interface.js';
import type { LocalNames } from '../models/catalog.model.js';
import {
  cityCodeSchema,
  countryCodeSchema,
  createCitySchema,
  listCitiesQuerySchema,
  stateCodeSchema,
  updateCitySchema,
} from '../validations/catalog.validation.js';
import { requireActiveCountry } from './country.service.js';
import { requireActiveState } from './state.service.js';

export type CityCatalogService = Pick<
  CatalogService,
  | 'createCity'
  | 'getCityById'
  | 'findCityById'
  | 'getCityByCode'
  | 'listCities'
  | 'updateCity'
  | 'setCityStatus'
  | 'filterActiveCityIds'
>;

/** Creates the city catalog domain service enforcing parent country/state activation rules. */
export function createCityService(repository: CatalogRepository): CityCatalogService {
  return {
    async createCity(input) {
      const data = parse(createCitySchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          if (data.status === 'active') {
            await requireActiveCountry(repository, data.countryCode, session);
            await requireActiveState(repository, data.countryCode, data.stateCode, session);
          } else if (!(await repository.stateExists(data.countryCode, data.stateCode, session))) {
            throw new AppError('VALIDATION_ERROR', 'Unknown state', {
              errors: [{ path: 'stateCode', message: 'Unknown state' }],
            });
          }
          const created = await repository.createCity(data, session);
          await recordAudit(
            {
              action: 'catalog.city_created',
              entity: 'city',
              entityId: created.id,
              newValue: data,
            },
            { session },
          );
          return created;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw new AppError(
            'CONFLICT',
            `City ${data.countryCode}-${data.stateCode}-${data.cityCode} already exists`,
          );
        }
        throw error;
      }
    },

    async getCityById(id) {
      if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
      const doc = await repository.findCityById(id);
      if (!doc) throw new AppError('NOT_FOUND', 'City not found');
      return doc;
    },

    async findCityById(id, session) {
      return repository.findCityById(id, session);
    },

    async getCityByCode(countryCode, stateCode, cityCode) {
      const doc = await repository.findCityByCode(
        parse(countryCodeSchema, countryCode),
        parse(stateCodeSchema, stateCode),
        parse(cityCodeSchema, cityCode),
      );
      if (!doc) throw new AppError('NOT_FOUND', 'City not found');
      return doc;
    },

    async listCities(query) {
      const { status, countryCode, stateCode, ...page } = parse(listCitiesQuerySchema, query);
      const { items, total } = await repository.listCities(
        {
          ...(status ? { status } : {}),
          ...(countryCode ? { countryCode } : {}),
          ...(stateCode ? { stateCode } : {}),
        },
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async updateCity(id, input) {
      const patch = parse(updateCitySchema, input);
      if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
      return repository.runInTransaction(async (session) => {
        const before = await repository.findCityById(id, session);
        if (!before) throw new AppError('NOT_FOUND', 'City not found');

        const set: Partial<{
          name: string;
          localNames: LocalNames;
          supportedLanguages: Language[];
        }> = {};
        if (patch.name !== undefined) set.name = patch.name;
        if (patch.localNames !== undefined) set.localNames = patch.localNames;
        if (patch.supportedLanguages !== undefined) {
          set.supportedLanguages = patch.supportedLanguages;
        }

        const after = await repository.updateCityFields(id, set, session);
        await recordAudit(
          {
            action: 'catalog.city_updated',
            entity: 'city',
            entityId: id,
            oldValue: Object.fromEntries(
              Object.keys(set).map((key) => [key, before[key as keyof typeof before]]),
            ),
            newValue: set,
          },
          { session },
        );
        return after as NonNullable<typeof after>;
      });
    },

    async setCityStatus(id, status) {
      if (!isObjectIdString(id)) throw new AppError('NOT_FOUND', 'City not found');
      return repository.runInTransaction(async (session) => {
        const current = await repository.findCityById(id, session);
        if (!current) throw new AppError('NOT_FOUND', 'City not found');
        if (current.status === status) return current;

        if (status === 'active') {
          await requireActiveCountry(repository, current.countryCode, session);
          await requireActiveState(repository, current.countryCode, current.stateCode, session);
        }
        const updated = await repository.updateCityStatus(id, status, session);
        await recordAudit(
          {
            action: 'catalog.city_status_changed',
            entity: 'city',
            entityId: id,
            oldValue: { status: current.status },
            newValue: { status },
          },
          { session },
        );
        return updated as NonNullable<typeof updated>;
      });
    },

    async filterActiveCityIds(cityIds) {
      return repository.findActiveCityIds(cityIds);
    },
  };
}
