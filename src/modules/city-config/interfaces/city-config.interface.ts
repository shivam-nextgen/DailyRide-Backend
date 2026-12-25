import type { ClientSession, Types } from 'mongoose';
import type { PageMeta } from '@/utils/pagination.js';
import type { CityConfig, VehicleConfig } from '../models/city-config.model.js';
import type { CityConfigValues } from '../validations/city-config.validation.js';

/** Stored version document fields returned from `cityConfigs` reads. */
export type StoredCityConfigRecord = CityConfig & {
  _id: { toString(): string };
  createdAt: Date;
};

/** Versioned city configuration snapshot returned to callers and pricing engines. */
export interface CityConfigDto extends CityConfigValues {
  id: string;
  cityId: string;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  version: number;
  status: CityConfig['status'];
  commissionBasisPoints: number;
  /** The detour limit to enforce: configured value, or `0` when still unset. */
  effectiveMaxDetourMeters: number;
  /** Corridor pickup radius cap to enforce (defaults to `1000`m when unset). */
  effectiveMaxPickupRadiusMeters?: number | undefined;
  /** Corridor drop radius cap to enforce (defaults to `1000`m when unset). */
  effectiveMaxDropRadiusMeters?: number | undefined;
  reason: string;
  effectiveFrom: Date;
  effectiveTo?: Date | undefined;
  createdAt: Date;
}

/** Result returned by `publishCityConfig`. */
export interface PublishResult {
  config: CityConfigDto;
  /** `false` when the patch changed nothing, so no new version was created. */
  changed: boolean;
}

/** Summary returned by `seedCityConfigs`. */
export interface SeedConfigResult {
  created: string[];
  existing: string[];
}

/** Payload persisted when inserting a new immutable city configuration version. */
export interface CreateCityConfigVersionRecord {
  cityId: Types.ObjectId;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  version: number;
  status: 'active';
  currency: CityConfig['currency'];
  timezone: string;
  commissionBasisPoints: number;
  minFarePaise: number;
  maxDetourMeters: number | null;
  maxPickupRadiusMeters: number | null;
  maxDropRadiusMeters: number | null;
  vehicles: Record<string, VehicleConfig>;
  reason: string;
  effectiveFrom: Date;
}

/** Persistence boundary for versioned `cityConfigs` records. */
export interface CityConfigRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  findActiveByCityId(
    cityId: string,
    session?: ClientSession,
  ): Promise<StoredCityConfigRecord | null>;
  findVersion(cityId: string, version: number): Promise<StoredCityConfigRecord | null>;
  listVersions(
    cityId: string,
    skip: number,
    limit: number,
  ): Promise<{ docs: StoredCityConfigRecord[]; total: number }>;
  existsForCity(cityId: string, session?: ClientSession): Promise<boolean>;
  createVersion(
    record: CreateCityConfigVersionRecord,
    session: ClientSession,
  ): Promise<StoredCityConfigRecord>;
  retireVersion(
    configId: { toString(): string },
    retiredAt: Date,
    session: ClientSession,
  ): Promise<void>;
}

/** Public service interface for reading and publishing versioned city configurations. */
export interface CityConfigService {
  getActiveCityConfig(cityId: string): Promise<CityConfigDto>;
  getCityConfigVersion(cityId: string, version: number): Promise<CityConfigDto>;
  listCityConfigVersions(
    query: unknown,
  ): Promise<{ items: readonly CityConfigDto[]; pagination: PageMeta }>;
  createInitialCityConfig(input: unknown): Promise<CityConfigDto>;
  publishCityConfig(cityId: string, input: unknown): Promise<PublishResult>;
}
