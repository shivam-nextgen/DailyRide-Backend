import { Schema, type Types } from 'mongoose';
import {
  countField,
  createSchema,
  defineModel,
  enumField,
  geoPointSchema,
  lockFields,
  paiseField,
  refField,
} from '../../database/schema-conventions.js';
import { BookingMode, VEHICLE_TYPE_CODE_PATTERN, type VehicleTypeCode } from '../../types/enums.js';
import { BIKE_PASSENGER_SEATS, MAX_PASSENGER_SEATS_ANY_TYPE } from '../vehicles/vehicle-rules.js';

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

export type RecurringRideDocument = RecurringRide & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const locationSchema = new Schema(
  {
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);

const waypointSchema = new Schema(
  {
    sequence: countField({ min: 1 }),
    address: { type: String, required: true, trim: true, minlength: 1, maxlength: 300 },
    location: { type: geoPointSchema, required: true },
  },
  { _id: false, strict: 'throw' },
);

const templateSchema = new Schema(
  {
    origin: { type: locationSchema, required: true },
    destination: { type: locationSchema, required: true },
    waypoints: { type: [waypointSchema], default: [] },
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

export const RecurringRideModel = defineModel<RecurringRide>('RecurringRide', recurringRideSchema);
