import type { RequestHandler } from 'express';
import type { CityConfigDto } from '@/modules/city-config/city-config.service.js';
import type { DriverService } from '@/modules/driver/driver.service.js';
import type { ServiceAreaEligibilityService } from '@/modules/service-areas/eligibility.service.js';
import type { VehicleService } from '@/modules/vehicles/vehicle.service.js';
import type { CapacityService } from '@/modules/capacity/index.js';
import type { MapsProvider } from '@/services/maps/maps-provider.js';
import type { BookingMode, Currency, RideStatus, VehicleTypeCode } from '@/types/enums.js';
import type { Clock } from '@/utils/date.js';
import type { PageMeta, PageQuery } from '@/utils/pagination.js';
import type { LngLat } from '@/utils/route-geometry.js';
import type { RecurringOccurrence } from '../helpers/recurrence.helper.js';
import type { RecurringRide, RecurringRideDocument } from '../models/recurring-ride.model.js';
import type { Ride, RideDocument } from '../models/ride.model.js';
import type { CreateRecurringRideBody } from '../validations/recurring-ride.validation.js';
import type { CreateRideBody, UpdateRideBody } from '../validations/ride.validation.js';

/** Public ride DTO returned to driver and internal consumers. */
export interface RideDto {
  id: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  cityCode: string;
  stateCode: string;
  countryCode: string;
  serviceAreaId: string;
  serviceAreaVersion: number;
  vehicleTypeCode: VehicleTypeCode;
  origin: { address: string; location: [number, number] };
  destination: { address: string; location: [number, number] };
  waypoints: { sequence: number; address: string; location: [number, number] }[];
  route: {
    encodedPolyline: string;
    geometry: { type: 'LineString'; coordinates: [number, number][] };
    distanceMeters: number;
    durationSeconds: number;
    routeProvider: string;
    routeVersion: number;
  };
  departureAt: string;
  expectedEndAt: string;
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  pricingSnapshot: {
    cityConfigId: string;
    cityConfigVersion: number;
    currency: Currency;
    timezone: string;
    minFarePaise: number;
    commissionBasisPoints: number;
  };
  bookingMode: BookingMode;
  womenOnly: boolean;
  driverDetourLimitMeters: number;
  pickupRadiusMeters?: number | undefined;
  dropRadiusMeters?: number | undefined;
  rules: string[];
  status: RideStatus;
  startedAt: string | null;
  endedAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  createdAt: string;
}

/** Backwards-compatible alias for `RideDto`. */
export type RideView = RideDto;

/** Persistence contract for published driver rides. */
export interface RideRepository {
  /** Checks whether the driver already has an active overlapping ride window. */
  hasOverlappingRide(input: {
    driverId: string;
    startsAt: Date;
    endsAt: Date;
    excludeRideId?: string | undefined;
  }): Promise<boolean>;
  /** Transactionally creates a ride after re-checking driver overlap conflicts. */
  create(ride: Ride): Promise<RideDocument>;
  /** Finds a ride owned by `driverId`, returning `null` for non-owners (prevents IDOR). */
  findOwnedById(driverId: string, rideId: string): Promise<RideDocument | null>;
  /** Lists paginated rides owned by `driverId`, optionally filtered by status. */
  listByDriver(input: {
    driverId: string;
    status?: RideStatus | undefined;
    page: PageQuery;
  }): Promise<{ docs: RideDocument[]; total: number }>;
  /** Atomically updates a ride only if owned by `driverId` and in `allowedStatuses`. */
  updateOwnedIfStatus(input: {
    driverId: string;
    rideId: string;
    allowedStatuses: readonly RideStatus[];
    set: Record<string, unknown>;
  }): Promise<RideDocument | null>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type RideStore = RideRepository;

/** Dependencies accepted by `createRideService`. */
export interface RideServiceDependencies {
  driver: DriverService;
  vehicles: VehicleService;
  maps: MapsProvider;
  eligibility: ServiceAreaEligibilityService;
  getCityConfig: (cityId: string) => Promise<CityConfigDto>;
  /** Initializes segment capacity bins right after a ride is published (E04/E05). */
  initializeRideSegments?: (input: {
    rideId: string;
    distanceMeters: number;
    capacity: number;
  }) => Promise<unknown>;
  /** Releases bookings, refunds 100% holds, and applies single strike on driver ride cancel (F09). */
  cancelRideBookings?: (input: {
    driverId: string;
    rideId: string;
    reason: string;
  }) => Promise<unknown>;
  repository?: RideRepository;
  store?: RideRepository;
  clock?: Clock;
}

/** Driver ride publishing, lifecycle management, and listing service. */
export interface RideService {
  create(userId: string, input: CreateRideBody): Promise<RideDto>;
  listMine(
    userId: string,
    input: { status?: RideStatus | undefined; page: PageQuery },
  ): Promise<{ items: RideDto[]; pagination: PageMeta }>;
  getMine(userId: string, rideId: string): Promise<RideDto>;
  update(userId: string, rideId: string, patch: UpdateRideBody): Promise<RideDto>;
  pause(userId: string, rideId: string): Promise<RideDto>;
  resume(userId: string, rideId: string): Promise<RideDto>;
  cancel(userId: string, rideId: string, reason: string): Promise<RideDto>;
  start(userId: string, rideId: string): Promise<RideDto>;
  complete(userId: string, rideId: string): Promise<RideDto>;
}

/** Public recurring ride template DTO. */
export interface RecurringRideDto {
  id: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  vehicleTypeCode: VehicleTypeCode;
  daysOfWeek: number[];
  localTime: string;
  startDate: string;
  endDate: string;
  timezone: string;
  bookingMode: BookingMode;
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  driverDetourLimitMeters: number;
  isActive: boolean;
  createdAt: string;
}

/** Backwards-compatible alias for `RecurringRideDto`. */
export type RecurringRideView = RecurringRideDto;

/** Summary of occurrence materialization for one recurring ride template. */
export interface GenerateSummary {
  templateId: string;
  created: string[];
  skipped: string[];
  failed: { localDate: string; reason: string }[];
}

/** Persistence contract for recurring ride templates. */
export interface RecurringRideRepository {
  /** Persists a new recurring ride template. */
  create(doc: RecurringRide): Promise<RecurringRideDocument>;
  /** Checks whether a ride instance already exists for `occurrenceKey`. */
  existsOccurrence?(occurrenceKey: string): Promise<boolean>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type RecurringRideStore = RecurringRideRepository;

/** Dependencies accepted by `createRecurringRideService`. */
export interface RecurringRideDependencies {
  driver: DriverService;
  vehicles: VehicleService;
  maps: MapsProvider;
  eligibility: ServiceAreaEligibilityService;
  getCityConfig: (cityId: string) => Promise<CityConfigDto>;
  repository?: RecurringRideRepository;
  store?: RecurringRideRepository;
  clock?: Clock;
}

/** Service managing recurring commute templates and idempotent occurrence generation. */
export interface RecurringRideService {
  createTemplate(userId: string, input: CreateRecurringRideBody): Promise<RecurringRideDto>;
  /**
   * Idempotently materializes upcoming ride instances for one template using a caller-supplied
   * creator (e.g. from the daily `create-recurring-rides` BullMQ job). Duplicate occurrence keys
   * and overlapping rides are skipped cleanly.
   */
  generateOccurrences(
    template: RecurringRideDocument,
    options: {
      daysAhead: number;
      createOccurrence: (occurrence: RecurringOccurrence) => Promise<void>;
    },
  ): Promise<GenerateSummary>;
}

/** Query filter input passed to `buildCandidateQuery`. */
export interface CandidateQueryInput {
  cityId: string;
  pickup: LngLat;
  departureTarget: Date;
  now: Date;
  windowMinutes: number;
  matchRadiusMeters: number;
  allowedVehicleTypes: readonly VehicleTypeCode[];
  seats: number;
  includeWomenOnly: boolean;
  excludeDriverId?: string | undefined;
}

/** Input payload for candidate ride discovery (E01). */
export interface CandidateSearchInput {
  pickup: LngLat;
  drop: LngLat;
  departureTarget: Date;
  seats: number;
  vehicleTypes?: readonly VehicleTypeCode[];
  windowMinutes?: number;
  matchRadiusMeters?: number;
  includeWomenOnly?: boolean;
  excludeDriverId?: string;
  page?: number;
  limit?: number;
}

/** Paginated candidate pool returned by `CandidateSearchService.findCandidates`. */
export interface CandidateSearchResult {
  cityId: string;
  items: RideDocument[];
  page: number;
  limit: number;
  hasMore: boolean;
}

/** Persistence contract for candidate ride queries and explain plan checks. */
export interface CandidateRepository {
  findCandidates(input: {
    filter: Record<string, unknown>;
    skip: number;
    limit: number;
  }): Promise<RideDocument[]>;
  explain?(filter: Record<string, unknown>): Promise<unknown>;
}

/** Backwards-compatible store alias for unit tests and DI wiring. */
export type CandidateStore = CandidateRepository;

/** Dependencies accepted by `createCandidateSearchService`. */
export interface CandidateSearchDependencies {
  eligibility: ServiceAreaEligibilityService;
  getCityConfig: (cityId: string) => Promise<CityConfigDto>;
  repository?: CandidateRepository;
  store?: CandidateRepository;
  clock?: Clock;
}

/** Non-authoritative candidate ride search service. */
export interface CandidateSearchService {
  /**
   * Returns bounded, non-authoritative ride candidates matching city, time window, enabled vehicle
   * categories, passenger seat upper bound, and pickup corridor.
   */
  findCandidates(input: CandidateSearchInput): Promise<CandidateSearchResult>;
  /** Runs MongoDB `explain('executionStats')` for query-plan verification. */
  explainCandidates(input: CandidateSearchInput): Promise<unknown>;
}

/** Projected segment availability summary for a search result item. */
export interface ProjectedAvailability {
  /** Minimum available seats across the passenger's overlapping route bins. */
  availableSeats: number;
  /** Overlapping bin indexes queried for this projection. */
  segmentIndexes: number[];
  /** Total bins initialized for the ride. */
  binCount: number;
}

/** Single ride search result DTO combining route match, availability, and segment fare quote. */
export interface RideSearchResultItem {
  rideId: string;
  driverId: string;
  vehicleId: string;
  cityId: string;
  vehicleTypeCode: VehicleTypeCode;
  bookingMode: BookingMode;
  womenOnly: boolean;
  departureAt: string;
  expectedEndAt: string;
  origin: { address: string; location: [number, number] };
  destination: { address: string; location: [number, number] };
  driverDetourLimitMeters: number;
  match: {
    pickupSnapped: [number, number];
    dropSnapped: [number, number];
    pickupFraction: number;
    dropFraction: number;
    pickupOffsetMeters: number;
    dropOffsetMeters: number;
    segmentDistanceMeters: number;
    requiresRoadDetourCheck: boolean;
  };
  availability: ProjectedAvailability;
  fareQuote: {
    currency: Currency;
    seats: number;
    farePaise: number;
    rawFarePaise: number;
    minimumFareApplied: boolean;
    commissionPaise: number;
    driverEarningPaise: number;
    pricingVersion: number;
    cityConfigVersion: number;
  };
}

/** Passenger ride search input payload. */
export interface RideSearchInput {
  passengerId: string;
  pickup: LngLat;
  drop: LngLat;
  departureAt: Date;
  seats: number;
  vehicleTypes?: readonly VehicleTypeCode[] | undefined;
  windowMinutes?: number | undefined;
  matchRadiusMeters?: number | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}

/** Non-authoritative passenger search response envelope. */
export interface RideSearchResponse {
  cityId: string;
  items: RideSearchResultItem[];
  page: number;
  limit: number;
  hasMore: boolean;
  /** Always false: booking re-verifies capacity, fare and ride state inside a transaction. */
  authoritative: false;
}

/** Dependencies accepted by `createRideSearchService`. */
export interface RideSearchServiceDependencies {
  candidates: CandidateSearchService;
  capacity: Pick<CapacityService, 'getSegmentsByRideIds'>;
  /** Optional server-side gender check so only verified female passengers see women-only rides. */
  canIncludeWomenOnly?: (passengerId: string) => Promise<boolean>;
  clock?: Clock;
}

/** High-level passenger ride search orchestration service. */
export interface RideSearchService {
  search(input: RideSearchInput): Promise<RideSearchResponse>;
}

/** Dependencies accepted by `createRideRouter` and `createRideController`. */
export interface RideRouterDependencies {
  rides: RideService;
  recurringRides: RecurringRideService;
  search: RideSearchService;
  /** Requires a valid access token and sets `req.auth`. */
  authenticate: RequestHandler;
}
