import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  lockFields,
  paiseField,
  refField,
} from '@/database/index.js';
import {
  BIKE_PASSENGER_SEATS,
  MAX_PASSENGER_SEATS_ANY_TYPE,
} from '@/modules/vehicles/vehicle-rules.js';
import { BookingMode, VEHICLE_TYPE_CODE_PATTERN, type VehicleTypeCode } from '@/types/enums.js';
import { rideLocationSchema, rideWaypointSchema } from './ride-subschemas.js';

/** Reusable ride configuration template stored on a recurring ride schedule. */
export interface RecurringRideTemplate {
  origin: { address: string; location: { type: 'Point'; coordinates: [number, number] } };
  destination: { address: string; location: { type: 'Point'; coordinates: [number, number] } };
  waypoints: {
    sequence: number;
    address: string;
    location: { type: 'Point'; coordinates: [number, number] };
  }[];
  totalPassengerSeats: number;
  pricePerSeatFullRoutePaise: number;
  bookingMode: BookingMode;
  womenOnly: boolean;
  driverDetourLimitMeters: number;
  rules: string[];
}

/** Recurring commute template materialized into individual `Ride` documents daily. */
export interface RecurringRide {
  driverId: Types.ObjectId;
  vehicleId: Types.ObjectId;
  cityId: Types.ObjectId;
  vehicleTypeCode: VehicleTypeCode;
  template: RecurringRideTemplate;
  /** 0 = Sunday .. 6 = Saturday in `timezone`. */
  daysOfWeek: number[];
  /** Wall-clock `HH:mm` in `timezone`. */
  localTime: string;
  /** Plain calendar dates (`YYYY-MM-DD`) in `timezone`. */
  startDate: string;
  endDate: string;
  timezone: string;
  isActive: boolean;
}

/** Hydrated lean or Mongoose document shape for `RecurringRide`. */
export type RecurringRideDocument = RecurringRide & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const templateSchema = new Schema(
  {
    origin: { type: rideLocationSchema, required: true },
    destination: { type: rideLocationSchema, required: true },
    waypoints: { type: [rideWaypointSchema], default: [] },
    totalPassengerSeats: countField({ min: 1 }),
    pricePerSeatFullRoutePaise: paiseField(),
    bookingMode: enumField(BookingMode),
    womenOnly: { type: Boolean, required: true, default: false },
    driverDetourLimitMeters: countField({ min: 0, default: 0 }),
    rules: { type: [{ type: String, trim: true, maxlength: 120 }], default: [] },
  },
  { _id: false, strict: 'throw' },
);

const recurringRideSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    vehicleId: { ...refField('vehicles'), immutable: true },
    cityId: { ...refField('cities'), immutable: true },
    vehicleTypeCode: {
      type: String,
      required: true,
      immutable: true,
      match: VEHICLE_TYPE_CODE_PATTERN,
    },
    template: { type: templateSchema, required: true },
    daysOfWeek: {
      type: [{ type: Number, min: 0, max: 6 }],
      required: true,
      validate: {
        validator: (value: unknown) =>
          Array.isArray(value) && value.length >= 1 && value.length <= 7,
        message: 'daysOfWeek must contain 1 to 7 entries (0..6)',
      },
    },
    localTime: { type: String, required: true, match: /^([01]\d|2[0-3]):([0-5]\d)$/ },
    startDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    endDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    timezone: { type: String, required: true, trim: true, maxlength: 64 },
    isActive: { type: Boolean, required: true, default: true },
  },
  { collection: 'recurringRides' },
);

recurringRideSchema.pre('validate', function () {
  const typeCode = this.get('vehicleTypeCode') as VehicleTypeCode;
  const seats = this.get('template.totalPassengerSeats') as number;
  if (typeCode === 'BIKE' && seats !== BIKE_PASSENGER_SEATS) {
    this.invalidate('template.totalPassengerSeats', 'A bike ride carries exactly one passenger');
  }
  if (seats > MAX_PASSENGER_SEATS_ANY_TYPE) {
    this.invalidate(
      'template.totalPassengerSeats',
      `totalPassengerSeats cannot exceed ${String(MAX_PASSENGER_SEATS_ANY_TYPE)}`,
    );
  }
});

lockFields(recurringRideSchema, ['driverId', 'vehicleId', 'cityId', 'vehicleTypeCode']);

/** Mongoose model for recurring commute templates (`recurringRides`). */
export const RecurringRideModel = defineModel<RecurringRide>('RecurringRide', recurringRideSchema);
