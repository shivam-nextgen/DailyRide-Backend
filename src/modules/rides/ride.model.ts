import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  geoPointSchema,
  isLngLat,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import {
  BookingMode,
  CancelledBy,
  Currency,
  RideStatus,
  VEHICLE_TYPE_CODE_PATTERN,
  type VehicleTypeCode,
} from '../../types/enums.js';
import { BIKE_PASSENGER_SEATS, MAX_PASSENGER_SEATS_ANY_TYPE } from '../vehicles/vehicle-rules.js';

export interface RideLocationPoint {
  address: string;
  location: { type: 'Point'; coordinates: [number, number] };
}

export interface RideWaypoint extends RideLocationPoint {
  sequence: number;
}

export interface RideRoute {
  encodedPolyline: string;
  geometry: { type: 'LineString'; coordinates: [number, number][] };
  distanceMeters: number;
  durationSeconds: number;
  routeProvider: string;
  routeVersion: number;
}

export interface RidePricingSnapshot {
  cityConfigId: Types.ObjectId;
  cityConfigVersion: number;
  currency: Currency;
  timezone: string;
  minFarePaise: number;
  commissionBasisPoints: number;
}

/**
 * A driver-published commute ride.
 *
 * - Owns its immutable city/service-area/pricing snapshots so later admin config changes never rewrite
 *   published rides.
 * - Never stores a single global `availableSeats` count as authoritative truth (segment capacity bins
 *   arrive in E04).
 * - Coordinates follow GeoJSON `[longitude, latitude]`. Money is integer paise. Timestamps are UTC.
 */
export interface Ride {
  driverId: Types.ObjectId;
  vehicleId: Types.ObjectId;
  recurringRideId?: Types.ObjectId | undefined;
  /** Deterministic `<recurringRideId>:<YYYY-MM-DD>` key ensuring idempotent generation. */
  recurringOccurrenceKey?: string | undefined;
  cityId: Types.ObjectId;
  cityCode: string;
  stateCode: string;
  countryCode: string;
  serviceAreaId: Types.ObjectId;
  serviceAreaVersion: number;
  vehicleTypeCode: VehicleTypeCode;
  origin: RideLocationPoint;
  destination: RideLocationPoint;
  route: RideRoute;
  waypoints: RideWaypoint[];
  departureAt: Date;
  /** Precomputed `departureAt + route.durationSeconds` used for overlap conflict checks. */
  expectedEndAt: Date;
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  pricingSnapshot: RidePricingSnapshot;
  bookingMode: BookingMode;
  womenOnly: boolean;
  driverDetourLimitMeters: number;
  /** Max distance (meters) from published route for passenger pickup (separate from detour policy). */
  pickupRadiusMeters?: number | undefined;
  /** Max distance (meters) from published route for passenger drop (separate from detour policy). */
  dropRadiusMeters?: number | undefined;
  rules: string[];
  status: RideStatus;
  startedAt?: Date | undefined;
  endedAt?: Date | undefined;
  cancelledBy?: CancelledBy | undefined;
  cancelReason?: string | undefined;
}

export type RideDocument = Ride & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };

const rideLocationSchema = new Schema(
  {
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);

const rideWaypointSchema = new Schema(
  {
    sequence: countField({ min: 1 }),
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);

const lineStringSchema = new Schema(
  {
    type: { type: String, enum: ['LineString'], required: true, default: 'LineString' },
    coordinates: {
      type: [[Number]],
      required: true,
      validate: {
        validator: (value: unknown) =>
          Array.isArray(value) && value.length >= 2 && value.every((pt) => isLngLat(pt)),
        message: 'route.geometry.coordinates must contain at least 2 valid [lng, lat] points',
      },
    },
  },
  { _id: false, strict: 'throw' },
);

const rideRouteSchema = new Schema(
  {
    encodedPolyline: { type: String, required: true, minlength: 1 },
    geometry: { type: lineStringSchema, required: true },
    distanceMeters: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    durationSeconds: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    routeProvider: { type: String, required: true, trim: true, maxlength: 40 },
    routeVersion: countField({ min: 1, default: 1 }),
  },
  { _id: false, strict: 'throw' },
);

const pricingSnapshotSchema = new Schema(
  {
    cityConfigId: refField('cityConfigs'),
    cityConfigVersion: countField({ min: 1 }),
    currency: enumField(Currency),
    timezone: { type: String, required: true, trim: true, maxlength: 64 },
    minFarePaise: paiseField(),
    commissionBasisPoints: countField({ min: 0 }),
  },
  { _id: false, strict: 'throw' },
);

const rideSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    vehicleId: { ...refField('vehicles'), immutable: true },
    recurringRideId: refField('recurringRides', { required: false }),
    recurringOccurrenceKey: { type: String, trim: true, maxlength: 64, immutable: true },
    cityId: { ...refField('cities'), immutable: true },
    cityCode: { type: String, required: true, immutable: true, uppercase: true },
    stateCode: { type: String, required: true, immutable: true, uppercase: true },
    countryCode: { type: String, required: true, immutable: true, uppercase: true },
    serviceAreaId: { ...refField('serviceAreas'), immutable: true },
    serviceAreaVersion: { ...countField({ min: 1 }), immutable: true },
    vehicleTypeCode: {
      type: String,
      required: true,
      immutable: true,
      match: VEHICLE_TYPE_CODE_PATTERN,
    },
    origin: { type: rideLocationSchema, required: true },
    destination: { type: rideLocationSchema, required: true },
    route: { type: rideRouteSchema, required: true },
    waypoints: {
      type: [rideWaypointSchema],
      default: [],
      validate: {
        validator: (value: unknown) => Array.isArray(value) && value.length <= 5,
        message: 'A ride can have at most 5 waypoints',
      },
    },
    departureAt: { type: Date, required: true },
    expectedEndAt: { type: Date, required: true },
    totalPassengerSeats: countField({ min: 1 }),
    pricePerSeatFullRoutePaise: paiseField(),
    pricingSnapshot: { type: pricingSnapshotSchema, required: true },
    bookingMode: enumField(BookingMode),
    womenOnly: { type: Boolean, required: true, default: false },
    driverDetourLimitMeters: countField({ min: 0, default: 0 }),
    pickupRadiusMeters: countField({ min: 100, default: 1_000 }),
    dropRadiusMeters: countField({ min: 100, default: 1_000 }),
    rules: {
      type: [{ type: String, trim: true, maxlength: 120 }],
      default: [],
      validate: {
        validator: (value: unknown) => Array.isArray(value) && value.length <= 10,
        message: 'A ride can have at most 10 rules',
      },
    },
    status: enumField(RideStatus, { default: 'scheduled' }),
    startedAt: { type: Date },
    endedAt: { type: Date },
    cancelledBy: enumField(CancelledBy, { required: false }),
    cancelReason: { type: String, trim: true, maxlength: 500 },
  },
  { collection: 'rides' },
);

rideSchema.pre('validate', function () {
  const typeCode = this.get('vehicleTypeCode') as VehicleTypeCode;
  const seats = this.get('totalPassengerSeats') as number;
  if (typeCode === 'BIKE' && seats !== BIKE_PASSENGER_SEATS) {
    this.invalidate('totalPassengerSeats', 'A bike ride carries exactly one passenger');
  }
  if (seats > MAX_PASSENGER_SEATS_ANY_TYPE) {
    this.invalidate(
      'totalPassengerSeats',
      `totalPassengerSeats cannot exceed ${String(MAX_PASSENGER_SEATS_ANY_TYPE)}`,
    );
  }
});

lockFields(rideSchema, [
  'driverId',
  'vehicleId',
  'cityId',
  'cityCode',
  'stateCode',
  'countryCode',
  'serviceAreaId',
  'serviceAreaVersion',
  'vehicleTypeCode',
  'pricingSnapshot',
]);

export const RideModel = defineModel<Ride>('Ride', rideSchema);
