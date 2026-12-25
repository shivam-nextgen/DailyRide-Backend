import type { ClientSession } from 'mongoose';
import type { ActivationStatus, Language } from '@/types/enums.js';
import type { PageMeta } from '@/utils/pagination.js';
import type { City, Country, LocalNames, State } from '../models/catalog.model.js';
import type {
  CreateCityInput,
  CreateCountryInput,
  CreateStateInput,
  UpdateCityInput,
} from '../validations/catalog.validation.js';

interface Timestamps {
  createdAt: Date;
  updatedAt: Date;
}

type WithId<T> = T & Timestamps & { id: string };

/** Public country representation returned by catalog operations. */
export type CountryDto = WithId<Country>;

/** Public state representation returned by catalog operations. */
export type StateDto = WithId<State>;

/** Public city representation returned by catalog operations. */
export type CityDto = WithId<City>;

/** Result summary returned by `seedCatalog`. */
export interface SeedResult {
  created: string[];
  existing: string[];
}

/** Persistence boundary for country, state, and city catalog documents. */
export interface CatalogRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  createCountry(
    data: { countryCode: string; name: string; status: ActivationStatus },
    session: ClientSession,
  ): Promise<CountryDto>;
  findCountryByCode(countryCode: string, session?: ClientSession): Promise<CountryDto | null>;
  listCountries(
    filter: { status?: ActivationStatus },
    skip: number,
    limit: number,
  ): Promise<{ items: CountryDto[]; total: number }>;
  updateCountryName(
    countryCode: string,
    name: string,
    session: ClientSession,
  ): Promise<CountryDto | null>;
  updateCountryStatus(
    countryCode: string,
    status: ActivationStatus,
    session: ClientSession,
  ): Promise<CountryDto | null>;
  hasActiveStates(countryCode: string, session: ClientSession): Promise<boolean>;
  requireActiveCountry(countryCode: string, session: ClientSession): Promise<boolean>;
  countryExists(countryCode: string, session: ClientSession): Promise<boolean>;

  createState(
    data: { countryCode: string; stateCode: string; name: string; status: ActivationStatus },
    session: ClientSession,
  ): Promise<StateDto>;
  findStateByCode(
    countryCode: string,
    stateCode: string,
    session?: ClientSession,
  ): Promise<StateDto | null>;
  listStates(
    filter: { status?: ActivationStatus; countryCode?: string },
    skip: number,
    limit: number,
  ): Promise<{ items: StateDto[]; total: number }>;
  updateStateName(
    countryCode: string,
    stateCode: string,
    name: string,
    session: ClientSession,
  ): Promise<StateDto | null>;
  updateStateStatus(
    countryCode: string,
    stateCode: string,
    status: ActivationStatus,
    session: ClientSession,
  ): Promise<StateDto | null>;
  hasActiveCities(countryCode: string, stateCode: string, session: ClientSession): Promise<boolean>;
  requireActiveState(
    countryCode: string,
    stateCode: string,
    session: ClientSession,
  ): Promise<boolean>;
  stateExists(countryCode: string, stateCode: string, session: ClientSession): Promise<boolean>;

  createCity(
    data: {
      countryCode: string;
      stateCode: string;
      cityCode: string;
      name: string;
      localNames: LocalNames;
      supportedLanguages: Language[];
      status: ActivationStatus;
    },
    session: ClientSession,
  ): Promise<CityDto>;
  findCityById(id: string, session?: ClientSession): Promise<CityDto | null>;
  findCityByCode(countryCode: string, stateCode: string, cityCode: string): Promise<CityDto | null>;
  listCities(
    filter: { status?: ActivationStatus; countryCode?: string; stateCode?: string },
    skip: number,
    limit: number,
  ): Promise<{ items: CityDto[]; total: number }>;
  updateCityFields(
    id: string,
    set: Partial<{ name: string; localNames: LocalNames; supportedLanguages: Language[] }>,
    session: ClientSession,
  ): Promise<CityDto | null>;
  updateCityStatus(
    id: string,
    status: ActivationStatus,
    session: ClientSession,
  ): Promise<CityDto | null>;
  findActiveCityIds(cityIds: readonly string[]): Promise<ReadonlySet<string>>;
}

/** Public service surface for managing and querying geographic catalog entries. */
export interface CatalogService {
  createCountry(input: CreateCountryInput): Promise<CountryDto>;
  getCountry(countryCode: string): Promise<CountryDto>;
  listCountries(query: unknown): Promise<{ items: readonly CountryDto[]; pagination: PageMeta }>;
  renameCountry(countryCode: string, input: unknown): Promise<CountryDto>;
  setCountryStatus(countryCode: string, status: ActivationStatus): Promise<CountryDto>;

  createState(input: CreateStateInput): Promise<StateDto>;
  getState(countryCode: string, stateCode: string): Promise<StateDto>;
  listStates(query: unknown): Promise<{ items: readonly StateDto[]; pagination: PageMeta }>;
  renameState(countryCode: string, stateCode: string, input: unknown): Promise<StateDto>;
  setStateStatus(
    countryCode: string,
    stateCode: string,
    status: ActivationStatus,
  ): Promise<StateDto>;

  createCity(input: CreateCityInput): Promise<CityDto>;
  getCityById(id: string): Promise<CityDto>;
  findCityById(id: string, session?: ClientSession): Promise<CityDto | null>;
  getCityByCode(countryCode: string, stateCode: string, cityCode: string): Promise<CityDto>;
  listCities(query: unknown): Promise<{ items: readonly CityDto[]; pagination: PageMeta }>;
  updateCity(id: string, input: UpdateCityInput): Promise<CityDto>;
  setCityStatus(id: string, status: ActivationStatus): Promise<CityDto>;
  filterActiveCityIds(cityIds: readonly string[]): Promise<ReadonlySet<string>>;
}
