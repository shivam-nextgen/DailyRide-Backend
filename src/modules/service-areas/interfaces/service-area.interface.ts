import type { ClientSession, Types } from 'mongoose';
import type { PageMeta } from '@/utils/pagination.js';
import type { LngLat } from '@/utils/route-geometry.js';
import type { ServiceArea } from '../models/service-area.model.js';
import type { CreateServiceAreaInput } from '../validations/service-area.validation.js';

/** Summary DTO for a service-area version without the heavy GeoJSON boundary payload. */
export type ServiceAreaSummary = Omit<ServiceArea, 'boundary' | 'cityId'> & {
  id: string;
  cityId: string;
  createdAt: Date;
  updatedAt: Date;
};

/** Full service-area version DTO including GeoJSON polygon boundary geometry. */
export type ServiceAreaDetail = ServiceAreaSummary & { boundary: ServiceArea['boundary'] };

/** Summary returned by `seedServiceAreas`. */
export interface SeedAreaResult {
  created: string[];
  unchanged: string[];
}

/** Resolved active city and service-zone snapshot for a point. */
export interface EligibleZoneMatch {
  cityId: string;
  cityCode: string;
  stateCode: string;
  countryCode: string;
  serviceAreaId: string;
  zoneCode: string;
  serviceAreaVersion: number;
}

/** Verified ride trip service-area snapshot across origin, destination, and corridor samples. */
export interface TripEligibilityResult {
  cityId: string;
  cityCode: string;
  stateCode: string;
  countryCode: string;
  originZone: EligibleZoneMatch;
  destinationZone: EligibleZoneMatch;
  /** Snapshot of the origin zone's version. */
  serviceAreaId: string;
  serviceAreaVersion: number;
}

/** Verified passenger pickup/drop service-area snapshot within a ride's active city. */
export interface PickupDropEligibilityResult {
  cityId: string;
  pickupZone: EligibleZoneMatch;
  dropZone: EligibleZoneMatch;
}

/** Injectable dependencies for `createServiceAreaEligibilityService`. */
export interface EligibilityDependencies {
  locateZones?: (input: { point: LngLat; cityId?: string }) => Promise<ServiceAreaSummary[]>;
  filterActiveCityIds?: (cityIds: readonly string[]) => Promise<ReadonlySet<string>>;
}

/** Service enforcing all-India city and polygon service-area eligibility rules. */
export interface ServiceAreaEligibilityService {
  /** Resolves the active city/zone containing `point`, or throws `422 OUT_OF_SERVICE_AREA`. */
  resolvePoint(
    point: LngLat,
    options?: { cityId?: string; field?: string },
  ): Promise<EligibleZoneMatch>;
  /** Validates ride origin, destination, same active city, and optional route corridor. */
  validateTrip(input: {
    origin: LngLat;
    destination: LngLat;
    routePoints?: readonly LngLat[];
    maxRouteSamples?: number;
  }): Promise<TripEligibilityResult>;
  /** Validates passenger pickup and drop against the ride's active city. */
  validatePickupDrop(input: {
    pickup: LngLat;
    drop: LngLat;
    expectedCityId: string;
  }): Promise<PickupDropEligibilityResult>;
}

/** Payload persisted when creating a draft service-area version. */
export interface CreateServiceAreaDraftRecord {
  cityId: Types.ObjectId;
  countryCode: string;
  stateCode: string;
  cityCode: string;
  zoneCode: string;
  name: string;
  version: number;
  status: 'draft';
  boundary: ServiceArea['boundary'];
  boundaryHash: string;
  vertexCount: number;
  polygonCount: number;
  areaKm2: number;
  bbox: number[];
  source?: string;
  notes?: string;
}

/** Persistence boundary for versioned GeoJSON service-area zones. */
export interface ServiceAreaRepository {
  runInTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  findLatestVersion(
    cityId: string,
    zoneCode: string,
    session: ClientSession,
  ): Promise<number | null>;
  findVersionByBoundaryHash(
    cityId: string,
    zoneCode: string,
    boundaryHash: string,
    session: ClientSession,
  ): Promise<number | null>;
  findSeedVersionByHash(
    cityId: string,
    zoneCode: string,
    boundaryHash: string,
  ): Promise<{ version: number; status: ServiceArea['status'] } | null>;
  createDraft(
    record: CreateServiceAreaDraftRecord,
    session: ClientSession,
  ): Promise<ServiceAreaDetail>;
  findSummaryById(id: string, session?: ClientSession): Promise<ServiceAreaSummary | null>;
  findDetailById(id: string): Promise<ServiceAreaDetail | null>;
  findActiveZoneVersion(
    cityId: string,
    zoneCode: string,
    session: ClientSession,
  ): Promise<{ id: string; version: number } | null>;
  retireById(
    id: string,
    retiredAt: Date,
    session: ClientSession,
  ): Promise<ServiceAreaSummary | null>;
  activateById(
    id: string,
    activatedAt: Date,
    session: ClientSession,
  ): Promise<ServiceAreaSummary | null>;
  list(
    filter: {
      cityId?: string;
      zoneCode?: string;
      status?: ServiceArea['status'];
    },
    skip: number,
    limit: number,
  ): Promise<{ items: ServiceAreaSummary[]; total: number }>;
  locateActiveContainingPoint(
    point: [number, number],
    cityId?: string,
  ): Promise<ServiceAreaSummary[]>;
}

/** Service managing versioned GeoJSON service areas and spatial lookups. */
export interface ServiceAreaService {
  createServiceAreaDraft(input: CreateServiceAreaInput): Promise<ServiceAreaDetail>;
  activateServiceArea(id: string): Promise<ServiceAreaSummary>;
  retireServiceArea(id: string): Promise<ServiceAreaSummary>;
  getServiceArea(
    id: string,
    options?: { includeBoundary?: boolean },
  ): Promise<ServiceAreaDetail | ServiceAreaSummary>;
  listServiceAreas(
    query: unknown,
  ): Promise<{ items: readonly ServiceAreaSummary[]; pagination: PageMeta }>;
  locateServiceArea(input: unknown): Promise<ServiceAreaSummary[]>;
}
