import { Types } from 'mongoose';
import { getLogger } from '../../config/logger.js';
import { inTransaction } from '../../database/transaction.js';
import { AppError } from '../../errors/app-error.js';
import type { MapsProvider } from '../../services/maps/maps-provider.js';
import type { BookingMode, Currency, RideStatus, VehicleTypeCode } from '../../types/enums.js';
import { addSeconds, systemClock, type Clock } from '../../utils/date.js';
import {
  buildPageMeta,
  toSkipLimit,
  type PageMeta,
  type PageQuery,
} from '../../utils/pagination.js';
import { decodePolyline, pointsToLineString } from '../../utils/route-geometry.js';
import type { CityConfigDto } from '../city-config/city-config.service.js';
import type { DriverService } from '../driver/driver.service.js';
import type { ServiceAreaEligibilityService } from '../service-areas/eligibility.service.js';
import { BIKE_PASSENGER_SEATS } from '../vehicles/vehicle-rules.js';
import type { VehicleService } from '../vehicles/vehicle.service.js';
import { validateDriverDetourLimit } from './detour-policy.js';
import {
  allowedRidePredecessors,
  EDITABLE_RIDE_STATUSES,
  OVERLAP_BLOCKING_RIDE_STATUSES,
} from './ride-status.js';
import { RideModel, type Ride, type RideDocument } from './ride.model.js';
import type { CreateRideBody, UpdateRideBody } from './ride.validation.js';

/** Minimum road distance for a publishable ride (rejects origin == destination trips). */
export const MIN_RIDE_DISTANCE_METERS = 500;
/** Drivers can start a scheduled ride up to this many minutes before departure. */
export const MAX_EARLY_START_MINUTES = 60;

export interface RideView {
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

export interface RideStore {
  hasOverlappingRide(input: {
    driverId: string;
    startsAt: Date;
    endsAt: Date;
    excludeRideId?: string | undefined;
  }): Promise<boolean>;
  create(ride: Ride): Promise<RideDocument>;
  findOwnedById(driverId: string, rideId: string): Promise<RideDocument | null>;
  listByDriver(input: {
    driverId: string;
    status?: RideStatus | undefined;
    page: PageQuery;
  }): Promise<{ docs: RideDocument[]; total: number }>;
  /** Atomically updates a ride only if it belongs to `driverId` and has one of `allowedStatuses`. */
  updateOwnedIfStatus(input: {
    driverId: string;
    rideId: string;
    allowedStatuses: readonly RideStatus[];
    set: Record<string, unknown>;
  }): Promise<RideDocument | null>;
}

const defaultRideStore: RideStore = {
  async hasOverlappingRide({ driverId, startsAt, endsAt, excludeRideId }) {
    const conflict = await RideModel.exists({
      driverId: new Types.ObjectId(driverId),
      ...(excludeRideId ? { _id: { $ne: new Types.ObjectId(excludeRideId) } } : {}),
      status: { $in: OVERLAP_BLOCKING_RIDE_STATUSES },
      departureAt: { $lt: endsAt },
      expectedEndAt: { $gt: startsAt },
    });
    return conflict !== null;
  },

  async create(ride) {
    return inTransaction(async (session) => {
      const overlap = await RideModel.exists({
        driverId: ride.driverId,
        status: { $in: OVERLAP_BLOCKING_RIDE_STATUSES },
        departureAt: { $lt: ride.expectedEndAt },
        expectedEndAt: { $gt: ride.departureAt },
      }).session(session);
      if (overlap) {
        throw new AppError(
          'CONFLICT',
          'You already have another active ride overlapping this time window.',
        );
      }
      const [created] = await RideModel.create([ride], { session });
      if (!created) throw new Error('Ride was not created');
      return created.toObject() as unknown as RideDocument;
    });
  },

  async findOwnedById(driverId, rideId) {
    return (await RideModel.findOne({
      _id: rideId,
      driverId: new Types.ObjectId(driverId),
    }).lean()) as unknown as RideDocument | null;
  },

  async listByDriver({ driverId, status, page }) {
    const { skip, limit } = toSkipLimit(page);
    const filter = {
      driverId: new Types.ObjectId(driverId),
      ...(status ? { status } : {}),
    };
    const [docs, total] = await Promise.all([
      RideModel.find(filter)
        .sort({ departureAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean() as unknown as Promise<RideDocument[]>,
      RideModel.countDocuments(filter),
    ]);
    return { docs, total };
  },

  async updateOwnedIfStatus({ driverId, rideId, allowedStatuses, set }) {
    return (await RideModel.findOneAndUpdate(
      {
        _id: rideId,
        driverId: new Types.ObjectId(driverId),
        status: { $in: allowedStatuses },
      },
      { $set: set },
      { returnDocument: 'after' },
    ).lean()) as unknown as RideDocument | null;
  },
};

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
  store?: RideStore;
  clock?: Clock;
}

export interface RideService {
  create(userId: string, input: CreateRideBody): Promise<RideView>;
  listMine(
    userId: string,
    input: { status?: RideStatus | undefined; page: PageQuery },
  ): Promise<{ items: RideView[]; pagination: PageMeta }>;
  getMine(userId: string, rideId: string): Promise<RideView>;
  update(userId: string, rideId: string, patch: UpdateRideBody): Promise<RideView>;
  pause(userId: string, rideId: string): Promise<RideView>;
  resume(userId: string, rideId: string): Promise<RideView>;
  cancel(userId: string, rideId: string, reason: string): Promise<RideView>;
  start(userId: string, rideId: string): Promise<RideView>;
  complete(userId: string, rideId: string): Promise<RideView>;
}

function toView(doc: RideDocument): RideView {
  return {
    id: doc._id.toHexString(),
    driverId: doc.driverId.toHexString(),
    vehicleId: doc.vehicleId.toHexString(),
    cityId: doc.cityId.toHexString(),
    cityCode: doc.cityCode,
    stateCode: doc.stateCode,
    countryCode: doc.countryCode,
    serviceAreaId: doc.serviceAreaId.toHexString(),
    serviceAreaVersion: doc.serviceAreaVersion,
    vehicleTypeCode: doc.vehicleTypeCode,
    origin: { address: doc.origin.address, location: doc.origin.location.coordinates },
    destination: {
      address: doc.destination.address,
      location: doc.destination.location.coordinates,
    },
    waypoints: doc.waypoints.map((wp) => ({
      sequence: wp.sequence,
      address: wp.address,
      location: wp.location.coordinates,
    })),
    route: {
      encodedPolyline: doc.route.encodedPolyline,
      geometry: doc.route.geometry,
      distanceMeters: doc.route.distanceMeters,
      durationSeconds: doc.route.durationSeconds,
      routeProvider: doc.route.routeProvider,
      routeVersion: doc.route.routeVersion,
    },
    departureAt: doc.departureAt.toISOString(),
    expectedEndAt: doc.expectedEndAt.toISOString(),
    totalPassengerSeats: doc.totalPassengerSeats,
    pricePerSeatFullRoutePaise: doc.pricePerSeatFullRoutePaise,
    pricingSnapshot: {
      cityConfigId: doc.pricingSnapshot.cityConfigId.toHexString(),
      cityConfigVersion: doc.pricingSnapshot.cityConfigVersion,
      currency: doc.pricingSnapshot.currency,
      timezone: doc.pricingSnapshot.timezone,
      minFarePaise: doc.pricingSnapshot.minFarePaise,
      commissionBasisPoints: doc.pricingSnapshot.commissionBasisPoints,
    },
    bookingMode: doc.bookingMode,
    womenOnly: doc.womenOnly,
    driverDetourLimitMeters: doc.driverDetourLimitMeters,
    pickupRadiusMeters: doc.pickupRadiusMeters ?? 1_000,
    dropRadiusMeters: doc.dropRadiusMeters ?? 1_000,
    rules: [...doc.rules],
    status: doc.status,
    startedAt: doc.startedAt ? doc.startedAt.toISOString() : null,
    endedAt: doc.endedAt ? doc.endedAt.toISOString() : null,
    cancelledBy: doc.cancelledBy ?? null,
    cancelReason: doc.cancelReason ?? null,
    createdAt: doc.createdAt.toISOString(),
  };
}

function assertDetourAndFareBand(input: {
  cityConfig: CityConfigDto;
  vehicleTypeCode: VehicleTypeCode;
  distanceMeters: number;
  detourLimitMeters?: number | undefined;
  pickupRadiusMeters?: number | undefined;
  dropRadiusMeters?: number | undefined;
  pricePaise?: number | undefined;
}): void {
  const {
    cityConfig,
    vehicleTypeCode,
    distanceMeters,
    detourLimitMeters,
    pickupRadiusMeters,
    dropRadiusMeters,
    pricePaise,
  } = input;
  const vehicleConfig = cityConfig.vehicles[vehicleTypeCode];
  if (!vehicleConfig) {
    throw new AppError(
      'FORBIDDEN',
      `${vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled in this city.`,
    );
  }
  if (detourLimitMeters !== undefined) {
    validateDriverDetourLimit(detourLimitMeters, cityConfig.effectiveMaxDetourMeters);
  }
  const maxPickupRadius = cityConfig.effectiveMaxPickupRadiusMeters ?? 1_000;
  if (pickupRadiusMeters !== undefined && pickupRadiusMeters > maxPickupRadius) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Pickup radius cannot exceed the city maximum of ${String(maxPickupRadius)} meters.`,
      {
        errors: [
          {
            path: 'pickup_radius_meters',
            message: `Maximum allowed pickup radius is ${String(maxPickupRadius)} meters`,
          },
        ],
      },
    );
  }
  const maxDropRadius = cityConfig.effectiveMaxDropRadiusMeters ?? 1_000;
  if (dropRadiusMeters !== undefined && dropRadiusMeters > maxDropRadius) {
    throw new AppError(
      'VALIDATION_ERROR',
      `Drop radius cannot exceed the city maximum of ${String(maxDropRadius)} meters.`,
      {
        errors: [
          {
            path: 'drop_radius_meters',
            message: `Maximum allowed drop radius is ${String(maxDropRadius)} meters`,
          },
        ],
      },
    );
  }
  if (pricePaise !== undefined && pricePaise < cityConfig.minFarePaise) {
    throw new AppError(
      'PRICE_OUT_OF_RANGE',
      `The price per seat must be at least ₹${(cityConfig.minFarePaise / 100).toFixed(2)}.`,
      {
        errors: [
          {
            path: 'price_per_seat_full_route_paise',
            minAllowedPaise: cityConfig.minFarePaise,
          },
        ],
      },
    );
  }
  if (
    pricePaise !== undefined &&
    vehicleConfig.minPricePerKmPaise !== null &&
    vehicleConfig.maxPricePerKmPaise !== null
  ) {
    const minAllowedPaise = Math.round((distanceMeters * vehicleConfig.minPricePerKmPaise) / 1000);
    const maxAllowedPaise = Math.round((distanceMeters * vehicleConfig.maxPricePerKmPaise) / 1000);
    if (pricePaise < minAllowedPaise || pricePaise > maxAllowedPaise) {
      throw new AppError(
        'PRICE_OUT_OF_RANGE',
        'The price per seat is outside the configured city fare band.',
        {
          errors: [
            {
              path: 'price_per_seat_full_route_paise',
              minAllowedPaise,
              maxAllowedPaise,
            },
          ],
        },
      );
    }
  }
}

const rideNotFound = (): AppError => new AppError('RIDE_NOT_FOUND', 'Ride not found.');

/**
 * Driver ride creation and listing. Enforces every confirmed business invariant on the server:
 * approved KYC, approved vehicle, master + city vehicle switches (Bike gated), verified RC seat
 * capacity (Bike = exactly 1 passenger), active service-area eligibility, server-side canonical
 * route generation, city fare-band & detour bounds, immutable pricing snapshot, and overlap check.
 */
export function createRideService(deps: RideServiceDependencies): RideService {
  const {
    driver,
    vehicles,
    maps,
    eligibility,
    getCityConfig,
    initializeRideSegments,
    cancelRideBookings,
  } = deps;
  const store = deps.store ?? defaultRideStore;
  const clock = deps.clock ?? systemClock;

  return {
    async create(userId, input) {
      // 1. Driver must be active and KYC approved.
      const { kycStatus } = await driver.getVerificationStatus(userId);
      if (kycStatus !== 'approved') {
        throw new AppError(
          'KYC_NOT_APPROVED',
          'Your driver KYC must be approved before publishing a ride.',
        );
      }

      // 2. Vehicle must belong to the driver, be approved, and its type must be legally enabled.
      const vehicle = await vehicles.getForRide(userId, input.vehicle_id);
      if (vehicle.status !== 'approved' || vehicle.passengerSeatCapacity === null) {
        throw new AppError(
          'FORBIDDEN',
          'This vehicle must be approved before you can publish a ride.',
        );
      }
      if (!vehicle.typeIsActive) {
        throw new AppError(
          'FORBIDDEN',
          `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled for rides yet.`,
        );
      }

      // 3. Enforce verified passenger seat capacity (and hard Bike == 1 passenger rule).
      const maxAllowedSeats =
        vehicle.vehicleTypeCode === 'BIKE' ? BIKE_PASSENGER_SEATS : vehicle.passengerSeatCapacity;
      if (
        vehicle.vehicleTypeCode === 'BIKE' &&
        input.total_passenger_seats !== BIKE_PASSENGER_SEATS
      ) {
        throw new AppError('VALIDATION_ERROR', 'A bike ride carries exactly one passenger.', {
          errors: [
            { path: 'total_passenger_seats', message: 'A bike carries exactly one passenger' },
          ],
        });
      }
      if (input.total_passenger_seats > maxAllowedSeats) {
        throw new AppError(
          'VALIDATION_ERROR',
          `This vehicle can carry at most ${String(maxAllowedSeats)} passenger seats.`,
          {
            errors: [
              {
                path: 'total_passenger_seats',
                message: `Maximum allowed passenger seats is ${String(maxAllowedSeats)}`,
              },
            ],
          },
        );
      }

      // 4. Compute canonical route server-side before checking the route corridor against service areas.
      const computed = await maps.computeRoute({
        origin: input.origin.location,
        destination: input.destination.location,
        ...(input.waypoints.length > 0
          ? { waypoints: input.waypoints.map((wp) => wp.location) }
          : {}),
      });
      if (computed.distanceMeters < MIN_RIDE_DISTANCE_METERS) {
        throw new AppError(
          'VALIDATION_ERROR',
          'Origin and destination are too close to publish a ride.',
          {
            errors: [
              {
                path: 'destination',
                message: `Route distance must be at least ${String(MIN_RIDE_DISTANCE_METERS)} meters`,
              },
            ],
          },
        );
      }
      const routePoints = decodePolyline(computed.encodedPolyline);
      const geometry = pointsToLineString(routePoints);

      // 5. Validate origin, destination, same active city, and route corridor.
      const area = await eligibility.validateTrip({
        origin: input.origin.location,
        destination: input.destination.location,
        routePoints,
      });

      // 6. Load live city configuration and validate vehicle switch, detour cap, and fare band.
      const cityConfig = await getCityConfig(area.cityId);
      const vehicleConfig = cityConfig.vehicles[vehicle.vehicleTypeCode];
      if (!vehicleConfig?.enabled) {
        throw new AppError(
          'FORBIDDEN',
          `${vehicle.vehicleTypeCode === 'BIKE' ? 'Bikes are' : 'This vehicle type is'} not enabled in this city.`,
        );
      }

      assertDetourAndFareBand({
        cityConfig,
        vehicleTypeCode: vehicle.vehicleTypeCode,
        distanceMeters: computed.distanceMeters,
        detourLimitMeters: input.driver_detour_limit_meters,
        pickupRadiusMeters: input.pickup_radius_meters,
        dropRadiusMeters: input.drop_radius_meters,
        pricePaise: input.price_per_seat_full_route_paise,
      });

      const expectedEndAt = addSeconds(input.departure_at, computed.durationSeconds);

      // Fast pre-check before entering the write transaction; `store.create` re-checks transactionally.
      if (
        await store.hasOverlappingRide({
          driverId: userId,
          startsAt: input.departure_at,
          endsAt: expectedEndAt,
        })
      ) {
        throw new AppError(
          'CONFLICT',
          'You already have another active ride overlapping this time window.',
        );
      }

      // Guard against departure time slipping into the past during slow upstream Maps calls.
      if (input.departure_at.getTime() <= clock.now().getTime()) {
        throw new AppError('VALIDATION_ERROR', 'Departure time must be in the future.', {
          errors: [{ path: 'departure_at', message: 'Departure time is in the past' }],
        });
      }

      const created = await store.create({
        driverId: new Types.ObjectId(userId),
        vehicleId: new Types.ObjectId(vehicle.id),
        cityId: new Types.ObjectId(area.cityId),
        cityCode: area.cityCode,
        stateCode: area.stateCode,
        countryCode: area.countryCode,
        serviceAreaId: new Types.ObjectId(area.serviceAreaId),
        serviceAreaVersion: area.serviceAreaVersion,
        vehicleTypeCode: vehicle.vehicleTypeCode,
        origin: {
          address: input.origin.address,
          location: { type: 'Point', coordinates: input.origin.location },
        },
        destination: {
          address: input.destination.address,
          location: { type: 'Point', coordinates: input.destination.location },
        },
        waypoints: input.waypoints.map((wp, index) => ({
          sequence: index + 1,
          address: wp.address,
          location: { type: 'Point', coordinates: wp.location },
        })),
        route: {
          encodedPolyline: computed.encodedPolyline,
          geometry,
          distanceMeters: computed.distanceMeters,
          durationSeconds: computed.durationSeconds,
          routeProvider: computed.provider,
          routeVersion: 1,
        },
        departureAt: input.departure_at,
        expectedEndAt,
        totalPassengerSeats: input.total_passenger_seats,
        pricePerSeatFullRoutePaise: input.price_per_seat_full_route_paise,
        pricingSnapshot: {
          cityConfigId: new Types.ObjectId(cityConfig.id),
          cityConfigVersion: cityConfig.version,
          currency: cityConfig.currency,
          timezone: cityConfig.timezone,
          minFarePaise: cityConfig.minFarePaise,
          commissionBasisPoints: cityConfig.commissionBasisPoints,
        },
        bookingMode: input.booking_mode,
        womenOnly: input.women_only,
        driverDetourLimitMeters: input.driver_detour_limit_meters,
        pickupRadiusMeters:
          input.pickup_radius_meters ??
          Math.min(1_000, cityConfig.effectiveMaxPickupRadiusMeters ?? 1_000),
        dropRadiusMeters:
          input.drop_radius_meters ??
          Math.min(1_000, cityConfig.effectiveMaxDropRadiusMeters ?? 1_000),
        rules: input.rules,
        status: 'scheduled',
      });

      if (initializeRideSegments) {
        await initializeRideSegments({
          rideId: created._id.toHexString(),
          distanceMeters: computed.distanceMeters,
          capacity: input.total_passenger_seats,
        });
      }

      getLogger().info(
        {
          userId,
          rideId: created._id.toHexString(),
          cityCode: area.cityCode,
          vehicleTypeCode: vehicle.vehicleTypeCode,
          distanceMeters: computed.distanceMeters,
        },
        'Ride published',
      );
      return toView(created);
    },

    async listMine(userId, { status, page }) {
      await driver.getVerificationStatus(userId);
      const { docs, total } = await store.listByDriver({ driverId: userId, status, page });
      return { items: docs.map(toView), pagination: buildPageMeta(page, total) };
    },

    async getMine(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const doc = await store.findOwnedById(userId, rideId);
      if (!doc) throw rideNotFound();
      return toView(doc);
    },

    async update(userId, rideId, patch) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      if (!EDITABLE_RIDE_STATUSES.includes(existing.status)) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be edited.`,
        );
      }

      if (
        patch.driver_detour_limit_meters !== undefined ||
        patch.pickup_radius_meters !== undefined ||
        patch.drop_radius_meters !== undefined ||
        patch.price_per_seat_full_route_paise !== undefined
      ) {
        const cityConfig = await getCityConfig(existing.cityId.toHexString());
        assertDetourAndFareBand({
          cityConfig,
          vehicleTypeCode: existing.vehicleTypeCode,
          distanceMeters: existing.route.distanceMeters,
          detourLimitMeters: patch.driver_detour_limit_meters,
          pickupRadiusMeters: patch.pickup_radius_meters,
          dropRadiusMeters: patch.drop_radius_meters,
          pricePaise: patch.price_per_seat_full_route_paise,
        });
      }

      const set: Record<string, unknown> = {};
      if (patch.departure_at !== undefined) {
        const expectedEndAt = addSeconds(patch.departure_at, existing.route.durationSeconds);
        const overlapping = await store.hasOverlappingRide({
          driverId: userId,
          startsAt: patch.departure_at,
          endsAt: expectedEndAt,
          excludeRideId: rideId,
        });
        if (overlapping) {
          throw new AppError(
            'CONFLICT',
            'You already have another active ride overlapping this time window.',
          );
        }
        set['departureAt'] = patch.departure_at;
        set['expectedEndAt'] = expectedEndAt;
      }
      if (patch.price_per_seat_full_route_paise !== undefined) {
        set['pricePerSeatFullRoutePaise'] = patch.price_per_seat_full_route_paise;
      }
      if (patch.booking_mode !== undefined) set['bookingMode'] = patch.booking_mode;
      if (patch.women_only !== undefined) set['womenOnly'] = patch.women_only;
      if (patch.driver_detour_limit_meters !== undefined) {
        set['driverDetourLimitMeters'] = patch.driver_detour_limit_meters;
      }
      if (patch.pickup_radius_meters !== undefined) {
        set['pickupRadiusMeters'] = patch.pickup_radius_meters;
      }
      if (patch.drop_radius_meters !== undefined) {
        set['dropRadiusMeters'] = patch.drop_radius_meters;
      }
      if (patch.rules !== undefined) set['rules'] = patch.rules;

      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: EDITABLE_RIDE_STATUSES,
        set,
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be updated.');
      }
      return toView(updated);
    },

    async pause(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('paused'),
        set: { status: 'paused' },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be paused.`,
        );
      }
      return toView(updated);
    },

    async resume(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      if (existing.status !== 'paused') {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be resumed.`,
        );
      }
      if (existing.departureAt.getTime() <= clock.now().getTime()) {
        throw new AppError('CONFLICT', 'This ride departure time has already passed.');
      }
      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: ['paused'],
        set: { status: 'scheduled' },
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be resumed.');
      }
      return toView(updated);
    },

    async cancel(userId, rideId, reason) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('cancelled'),
        set: {
          status: 'cancelled',
          cancelledBy: 'driver',
          cancelReason: reason,
          endedAt: clock.now(),
        },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be cancelled.`,
        );
      }
      if (cancelRideBookings) {
        await cancelRideBookings({ driverId: userId, rideId, reason });
      }
      getLogger().info({ userId, rideId, previousStatus: existing.status }, 'Ride cancelled');
      return toView(updated);
    },

    async start(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const allowed = allowedRidePredecessors('started');
      if (!allowed.includes(existing.status)) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be started.`,
        );
      }
      const now = clock.now();
      const earliestStartMs = existing.departureAt.getTime() - MAX_EARLY_START_MINUTES * 60_000;
      if (now.getTime() < earliestStartMs) {
        throw new AppError(
          'CONFLICT',
          `A ride can only be started up to ${String(MAX_EARLY_START_MINUTES)} minutes before departure.`,
        );
      }
      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowed,
        set: { status: 'started', startedAt: now },
      });
      if (!updated) {
        throw new AppError('CONFLICT', 'The ride changed state and could not be started.');
      }
      getLogger().info({ userId, rideId }, 'Ride started');
      return toView(updated);
    },

    async complete(userId, rideId) {
      await driver.getVerificationStatus(userId);
      const existing = await store.findOwnedById(userId, rideId);
      if (!existing) throw rideNotFound();
      const updated = await store.updateOwnedIfStatus({
        driverId: userId,
        rideId,
        allowedStatuses: allowedRidePredecessors('completed'),
        set: { status: 'completed', endedAt: clock.now() },
      });
      if (!updated) {
        throw new AppError(
          'CONFLICT',
          `A ride whose status is ${existing.status} cannot be completed.`,
        );
      }
      getLogger().info({ userId, rideId }, 'Ride completed');
      return toView(updated);
    },
  };
}
