import type { ClientSession } from 'mongoose';
import { isDuplicateKeyError } from '@/database/index.js';
import { AppError } from '@/errors/app-error.js';
import { recordAudit } from '@/modules/audit/audit.service.js';
import type { ActivationStatus, Language } from '@/types/enums.js';
import { asId, isObjectIdString, type CityId } from '@/types/ids.js';
import { buildPageMeta, paginated, toSkipLimit } from '@/utils/pagination.js';
import { parseInput as parse } from '@/utils/validation.js';
import type {
  CatalogRepository,
  CatalogService,
  CityDto,
} from '../interfaces/catalog.interface.js';
import type { LocalNames } from '../models/catalog.model.js';
import { createCatalogRepository } from '../repositories/catalog.repository.js';
import {
  cityCodeSchema,
  countryCodeSchema,
  createCitySchema,
  createCountrySchema,
  createStateSchema,
  listCitiesQuerySchema,
  listCountriesQuerySchema,
  listStatesQuerySchema,
  stateCodeSchema,
  updateCitySchema,
  updateNameSchema,
  type CreateCityInput,
  type CreateCountryInput,
  type CreateStateInput,
  type UpdateCityInput,
} from '../validations/catalog.validation.js';

function conflict(message: string): AppError {
  return new AppError('CONFLICT', message);
}

/**
 * Creates the catalog service enforcing country -> state -> city activation hierarchy
 * and immutable identity codes inside atomic transactions with audit logging.
 */
export function createCatalogService(
  repository: CatalogRepository = createCatalogRepository(),
): CatalogService {
  async function requireActiveCountry(countryCode: string, session: ClientSession): Promise<void> {
    if (!(await repository.requireActiveCountry(countryCode, session))) {
      throw conflict('Country is not active');
    }
  }

  async function requireActiveState(
    countryCode: string,
    stateCode: string,
    session: ClientSession,
  ): Promise<void> {
    if (!(await repository.requireActiveState(countryCode, stateCode, session))) {
      throw conflict('State is not active');
    }
  }

  return {
    async createCountry(input) {
      const data = parse(createCountrySchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          const created = await repository.createCountry(data, session);
          await recordAudit(
            {
              action: 'catalog.country_created',
              entity: 'country',
              entityId: created.countryCode,
              newValue: data,
            },
            { session },
          );
          return created;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw conflict(`Country ${data.countryCode} already exists`);
        }
        throw error;
      }
    },

    async getCountry(countryCode) {
      const code = parse(countryCodeSchema, countryCode);
      const country = await repository.findCountryByCode(code);
      if (!country) throw new AppError('NOT_FOUND', 'Country not found');
      return country;
    },

    async listCountries(query) {
      const { status, ...page } = parse(listCountriesQuerySchema, query);
      const { items, total } = await repository.listCountries(
        status ? { status } : {},
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async renameCountry(countryCode, input) {
      const code = parse(countryCodeSchema, countryCode);
      const { name } = parse(updateNameSchema, input);
      return repository.runInTransaction(async (session) => {
        const before = await repository.findCountryByCode(code, session);
        if (!before) throw new AppError('NOT_FOUND', 'Country not found');
        const after = await repository.updateCountryName(code, name, session);
        await recordAudit(
          {
            action: 'catalog.country_updated',
            entity: 'country',
            entityId: code,
            oldValue: { name: before.name },
            newValue: { name },
          },
          { session },
        );
        return after as NonNullable<typeof after>;
      });
    },

    async setCountryStatus(countryCode, status) {
      const code = parse(countryCodeSchema, countryCode);
      return repository.runInTransaction(async (session) => {
        const current = await repository.findCountryByCode(code, session);
        if (!current) throw new AppError('NOT_FOUND', 'Country not found');
        if (current.status === status) return current;

        if (status === 'inactive' && (await repository.hasActiveStates(code, session))) {
          throw conflict('Deactivate the active states of this country first');
        }
        const updated = await repository.updateCountryStatus(code, status, session);
        await recordAudit(
          {
            action: 'catalog.country_status_changed',
            entity: 'country',
            entityId: code,
            oldValue: { status: current.status },
            newValue: { status },
          },
          { session },
        );
        return updated as NonNullable<typeof updated>;
      });
    },

    async createState(input) {
      const data = parse(createStateSchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          if (data.status === 'active') {
            await requireActiveCountry(data.countryCode, session);
          } else if (!(await repository.countryExists(data.countryCode, session))) {
            throw new AppError('VALIDATION_ERROR', 'Unknown country', {
              errors: [{ path: 'countryCode', message: 'Unknown country' }],
            });
          }
          const created = await repository.createState(data, session);
          await recordAudit(
            {
              action: 'catalog.state_created',
              entity: 'state',
              entityId: `${data.countryCode}-${data.stateCode}`,
              newValue: data,
            },
            { session },
          );
          return created;
        });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw conflict(`State ${data.countryCode}-${data.stateCode} already exists`);
        }
        throw error;
      }
    },

    async getState(countryCode, stateCode) {
      const doc = await repository.findStateByCode(
        parse(countryCodeSchema, countryCode),
        parse(stateCodeSchema, stateCode),
      );
      if (!doc) throw new AppError('NOT_FOUND', 'State not found');
      return doc;
    },

    async listStates(query) {
      const { status, countryCode, ...page } = parse(listStatesQuerySchema, query);
      const { items, total } = await repository.listStates(
        { ...(status ? { status } : {}), ...(countryCode ? { countryCode } : {}) },
        toSkipLimit(page).skip,
        page.limit,
      );
      return paginated(items, buildPageMeta(page, total));
    },

    async renameState(countryCode, stateCode, input) {
      const parsedCountry = parse(countryCodeSchema, countryCode);
      const parsedState = parse(stateCodeSchema, stateCode);
      const { name } = parse(updateNameSchema, input);
      return repository.runInTransaction(async (session) => {
        const before = await repository.findStateByCode(parsedCountry, parsedState, session);
        if (!before) throw new AppError('NOT_FOUND', 'State not found');
        const after = await repository.updateStateName(parsedCountry, parsedState, name, session);
        await recordAudit(
          {
            action: 'catalog.state_updated',
            entity: 'state',
            entityId: `${parsedCountry}-${parsedState}`,
            oldValue: { name: before.name },
            newValue: { name },
          },
          { session },
        );
        return after as NonNullable<typeof after>;
      });
    },

    async setStateStatus(countryCode, stateCode, status) {
      const parsedCountry = parse(countryCodeSchema, countryCode);
      const parsedState = parse(stateCodeSchema, stateCode);
      return repository.runInTransaction(async (session) => {
        const current = await repository.findStateByCode(parsedCountry, parsedState, session);
        if (!current) throw new AppError('NOT_FOUND', 'State not found');
        if (current.status === status) return current;

        if (status === 'active') {
          await requireActiveCountry(parsedCountry, session);
        } else if (await repository.hasActiveCities(parsedCountry, parsedState, session)) {
          throw conflict('Deactivate the active cities of this state first');
        }
        const updated = await repository.updateStateStatus(
          parsedCountry,
          parsedState,
          status,
          session,
        );
        await recordAudit(
          {
            action: 'catalog.state_status_changed',
            entity: 'state',
            entityId: `${parsedCountry}-${parsedState}`,
            oldValue: { status: current.status },
            newValue: { status },
          },
          { session },
        );
        return updated as NonNullable<typeof updated>;
      });
    },

    async createCity(input) {
      const data = parse(createCitySchema, input);
      try {
        return await repository.runInTransaction(async (session) => {
          if (data.status === 'active') {
            await requireActiveCountry(data.countryCode, session);
            await requireActiveState(data.countryCode, data.stateCode, session);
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
          throw conflict(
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
          await requireActiveCountry(current.countryCode, session);
          await requireActiveState(current.countryCode, current.stateCode, session);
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

const defaultCatalogService = createCatalogService();

/** Creates a new country catalog entry. */
export const createCountry = (input: CreateCountryInput) =>
  defaultCatalogService.createCountry(input);
/** Fetches a single country by ISO alpha-2 code. */
export const getCountry = (countryCode: string) => defaultCatalogService.getCountry(countryCode);
/** Lists countries with optional activation status filtering. */
export const listCountries = (query: unknown) => defaultCatalogService.listCountries(query);
/** Updates a country's display name inside a transaction with audit logging. */
export const renameCountry = (countryCode: string, input: unknown) =>
  defaultCatalogService.renameCountry(countryCode, input);
/** Updates a country's activation status, blocking deactivation when states are active. */
export const setCountryStatus = (countryCode: string, status: ActivationStatus) =>
  defaultCatalogService.setCountryStatus(countryCode, status);

/** Creates a new state catalog entry under an existing (and active, if active) country. */
export const createState = (input: CreateStateInput) => defaultCatalogService.createState(input);
/** Fetches a single state by country and state code. */
export const getState = (countryCode: string, stateCode: string) =>
  defaultCatalogService.getState(countryCode, stateCode);
/** Lists states with optional country and activation status filters. */
export const listStates = (query: unknown) => defaultCatalogService.listStates(query);
/** Updates a state's display name inside a transaction with audit logging. */
export const renameState = (countryCode: string, stateCode: string, input: unknown) =>
  defaultCatalogService.renameState(countryCode, stateCode, input);
/** Updates a state's activation status, enforcing country/city activation hierarchy. */
export const setStateStatus = (countryCode: string, stateCode: string, status: ActivationStatus) =>
  defaultCatalogService.setStateStatus(countryCode, stateCode, status);

/** Creates a new city catalog entry under an existing (and active, if active) state and country. */
export const createCity = (input: CreateCityInput) => defaultCatalogService.createCity(input);
/** Fetches a city by ObjectId string or throws `NOT_FOUND`. */
export const getCityById = (id: string): Promise<CityDto> => defaultCatalogService.getCityById(id);
/** Looks up a city by ObjectId string, returning `null` when missing or malformed. */
export const findCityById = (id: string, session?: ClientSession): Promise<CityDto | null> =>
  defaultCatalogService.findCityById(id, session);
/** Fetches a city by country, state, and city code or throws `NOT_FOUND`. */
export const getCityByCode = (countryCode: string, stateCode: string, cityCode: string) =>
  defaultCatalogService.getCityByCode(countryCode, stateCode, cityCode);
/** Lists cities with optional country, state, and activation status filters. */
export const listCities = (query: unknown) => defaultCatalogService.listCities(query);
/** Updates editable metadata (`name`, `localNames`, `supportedLanguages`) of a city. */
export const updateCity = (id: string, input: UpdateCityInput) =>
  defaultCatalogService.updateCity(id, input);
/** Updates a city's activation status, requiring active parent country and state to activate. */
export const setCityStatus = (id: string, status: ActivationStatus) =>
  defaultCatalogService.setCityStatus(id, status);
/** Returns the subset of city ObjectId strings whose catalog status is currently `active`. */
export const filterActiveCityIds = (cityIds: readonly string[]) =>
  defaultCatalogService.filterActiveCityIds(cityIds);

/** Typed city id helper for modules storing a city reference. */
export const cityIdOf = (city: Pick<CityDto, 'id'>): CityId => asId<'City'>(city.id);
