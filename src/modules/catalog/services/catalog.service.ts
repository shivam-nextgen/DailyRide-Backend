import type { ClientSession } from 'mongoose';
import type { ActivationStatus } from '@/types/enums.js';
import { asId, type CityId } from '@/types/ids.js';
import type {
  CatalogRepository,
  CatalogService,
  CityDto,
} from '../interfaces/catalog.interface.js';
import { createCatalogRepository } from '../repositories/catalog.repository.js';
import type {
  CreateCityInput,
  CreateCountryInput,
  CreateStateInput,
  UpdateCityInput,
} from '../validations/catalog.validation.js';
import { createCityService } from './city.service.js';
import { createCountryService } from './country.service.js';
import { createStateService } from './state.service.js';

/**
 * Creates the catalog service composing country, state, and city operations while enforcing the
 * country -> state -> city activation hierarchy inside atomic transactions with audit logging.
 */
export function createCatalogService(
  repository: CatalogRepository = createCatalogRepository(),
): CatalogService {
  return {
    ...createCountryService(repository),
    ...createStateService(repository),
    ...createCityService(repository),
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
