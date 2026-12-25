import type { Query, Schema, Types } from 'mongoose';
import {
  createSchema,
  defineModel,
  enumField,
  lockFields,
  refField,
} from '../../database/schema-conventions.js';
import {
  ReviewReasonCode,
  VEHICLE_TYPE_CODE_PATTERN,
  VehicleStatus,
  type VehicleTypeCode,
} from '../../types/enums.js';
import {
  BIKE_PASSENGER_SEATS,
  MAX_PASSENGER_SEATS_ANY_TYPE,
  MAX_VEHICLES_PER_DRIVER,
} from './vehicle-rules.js';

/**
 * A kind of vehicle: Car or Bike. Master data, seeded by `npm run seed:vehicle-types` and changed with
 * `npm run vehicle-types`. `isActive` is the switch that decides whether drivers can register and get approved
 * vehicles of this type.
 */
/**
 * The bike rule for update queries. Document hooks (`pre('validate')`) do not run for `updateOne` and friends, so
 * an update that would give a bike more than one seat is refused here: if it sets one of `fields` to anything but 1
 * and matches a bike, it throws before it reaches the database. Raw driver access still bypasses it; the rule in
 * vehicle-rules.ts decides in that case.
 */
/**
 * Inspects a MongoDB update document and reports whether it could set a guarded seat field on a bike to anything
 * other than 1. Pure helper so unit tests can cover every operator without a database.
 */
export function mayWidenBikeSeats(
  update: unknown,
  fields: readonly string[],
): { needsExistingBikeCheck: boolean; invalidOnInsert: boolean } {
  if (!update) return { needsExistingBikeCheck: false, invalidOnInsert: false };
  // An aggregation-pipeline update can compute any value for any field: fail closed if a bike matches.
  if (Array.isArray(update)) return { needsExistingBikeCheck: true, invalidOnInsert: false };
  if (typeof update !== 'object') return { needsExistingBikeCheck: false, invalidOnInsert: false };

  const doc = update as Record<string, unknown>;
  const fieldSet = new Set(fields);
  const widensValue = (value: unknown): boolean =>
    value !== BIKE_PASSENGER_SEATS && value !== undefined;

  let needsExistingBikeCheck = false;
  let invalidOnInsert = false;

  for (const [key, value] of Object.entries(doc)) {
    if (!key.startsWith('$')) {
      if (fieldSet.has(key) && widensValue(value)) needsExistingBikeCheck = true;
      continue;
    }
    if (key === '$unset') continue; // clearing an optional seat field does not widen it
    if (value === null || typeof value !== 'object') continue;
    const entries = Object.entries(value as Record<string, unknown>);
    if (key === '$set') {
      if (entries.some(([field, v]) => fieldSet.has(field) && widensValue(v))) {
        needsExistingBikeCheck = true;
      }
    } else if (key === '$setOnInsert') {
      if (entries.some(([field, v]) => fieldSet.has(field) && widensValue(v))) {
        invalidOnInsert = true;
      }
    } else if (key === '$rename') {
      if (entries.some(([, target]) => typeof target === 'string' && fieldSet.has(target))) {
        needsExistingBikeCheck = true;
      }
    } else if (entries.some(([field]) => fieldSet.has(field))) {
      // Any other operator ($inc, $mul, $max, $min, $bit, etc.) touching a seat field can produce a value != 1.
      needsExistingBikeCheck = true;
    }
  }

  return { needsExistingBikeCheck, invalidOnInsert };
}

function guardBikeSeatsOnUpdate(
  schema: Schema,
  codeField: string,
  fields: readonly string[],
): void {
  schema.pre(
    ['updateOne', 'updateMany', 'findOneAndUpdate'],
    async function (this: Query<unknown, unknown>) {
      const update = this.getUpdate();
      const { needsExistingBikeCheck, invalidOnInsert } = mayWidenBikeSeats(update, fields);
      if (!needsExistingBikeCheck && !invalidOnInsert) return;

      const filter = this.getFilter() as Record<string, unknown>;
      if (invalidOnInsert) {
        const setOnInsert = (update as Record<string, unknown>)['$setOnInsert'] as
          Record<string, unknown> | undefined;
        const insertCode: unknown = setOnInsert?.[codeField] ?? filter[codeField];
        if (insertCode === 'BIKE') throw new Error('A bike carries exactly one passenger');
      }
      if (!needsExistingBikeCheck) return;

      const session = this.getOptions().session ?? null;
      const bike = await this.model
        // $and keeps the caller's filter intact. Spreading it would let `[codeField]: 'BIKE'` replace a filter on
        // the same field (an update of CAR would then look at the bike).
        .exists({ $and: [filter, { [codeField]: 'BIKE' }] })
        .session(session);
      if (bike) throw new Error('A bike carries exactly one passenger');
    },
  );
}
export interface VehicleType {
  code: VehicleTypeCode;
  name: string;
  /** Passenger seats a vehicle of this type may have at most. The driver is not counted. Bike is always 1. */
  maxPassengerSeats: number;
  /** Default passenger seats preselected when registering a vehicle of this type. Bike is always 1. */
  defaultPassengerSeats?: number | undefined;
  /** Document type codes required for vehicles of this type (e.g. `VEHICLE_RC`). */
  requiredDocCodes?: string[] | undefined;
  /** Document type codes accepted optionally for vehicles of this type (e.g. `VEHICLE_INSURANCE`). */
  optionalDocCodes?: string[] | undefined;
  isActive: boolean;
  sortOrder: number;
}

export type VehicleTypeDocument = VehicleType & {
  _id: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
};

const vehicleTypeSchema = createSchema(
  {
    code: { type: String, required: true, match: VEHICLE_TYPE_CODE_PATTERN },
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 50 },
    maxPassengerSeats: {
      type: Number,
      required: true,
      min: 1,
      max: MAX_PASSENGER_SEATS_ANY_TYPE,
      validate: {
        validator: Number.isSafeInteger,
        message: 'maxPassengerSeats must be a whole number',
      },
    },
    defaultPassengerSeats: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
      max: MAX_PASSENGER_SEATS_ANY_TYPE,
      validate: {
        validator: Number.isSafeInteger,
        message: 'defaultPassengerSeats must be a whole number',
      },
    },
    requiredDocCodes: {
      type: [String],
      default: [],
    },
    optionalDocCodes: {
      type: [String],
      default: [],
    },
    isActive: { type: Boolean, required: true, default: false },
    sortOrder: { type: Number, required: true, default: 0, min: 0 },
  },
  { collection: 'vehicleTypes' },
);
vehicleTypeSchema.pre('validate', function () {
  // The one-passenger rule of bikes also holds for the master data itself.
  if (this.get('code') === 'BIKE') {
    if (this.get('maxPassengerSeats') !== BIKE_PASSENGER_SEATS) {
      this.invalidate('maxPassengerSeats', 'A bike carries exactly one passenger');
    }
    const def = this.get('defaultPassengerSeats') as number | undefined;
    if (def !== undefined && def !== BIKE_PASSENGER_SEATS) {
      this.invalidate('defaultPassengerSeats', 'A bike carries exactly one passenger');
    }
  }
  const maxSeats = this.get('maxPassengerSeats') as number | undefined;
  const defaultSeats = this.get('defaultPassengerSeats') as number | undefined;
  if (maxSeats !== undefined && defaultSeats !== undefined && defaultSeats > maxSeats) {
    this.invalidate('defaultPassengerSeats', 'Default seats cannot exceed max seats');
  }
});
lockFields(vehicleTypeSchema, ['code']);
guardBikeSeatsOnUpdate(vehicleTypeSchema, 'code', ['maxPassengerSeats', 'defaultPassengerSeats']);

export const VehicleTypeModel = defineModel<VehicleType>('VehicleType', vehicleTypeSchema);

/**
 * A vehicle of a driver. `driverId` is the driver's user id.
 *
 * - `declaredPassengerSeats` is what the driver says. `passengerSeatCapacity` is the number a reviewer verified
 *   (from the registration certificate) when approving, and is the only number rides may use.
 * - `slot` (0 to MAX_VEHICLES_PER_DRIVER - 1) is unique per driver, which caps the number of vehicles even when
 *   several are added at the same moment.
 * - At most one vehicle per driver is the default (unique partial index). The first vehicle becomes the default.
 * - The registration number is unique across all drivers (index `plateNumber_unique`).
 */
export interface Vehicle {
  driverId: Types.ObjectId;
  vehicleTypeId: Types.ObjectId;
  vehicleTypeCode: VehicleTypeCode;
  make: string;
  model: string;
  color: string;
  year: number;
  /** Normalised, for example GJ05AB1234. */
  plateNumber: string;
  declaredPassengerSeats: number;
  /** Optional fuel type (e.g. petrol, diesel, cng, ev). */
  fuelType?: 'petrol' | 'diesel' | 'cng' | 'ev' | undefined;
  /** Set when the vehicle is approved. */
  passengerSeatCapacity?: number | undefined;
  acAvailable: boolean;
  status: VehicleStatus;
  rejectionReason?: string | undefined;
  rejectionReasonCode?: ReviewReasonCode | undefined;
  approvedBy?: Types.ObjectId | undefined;
  approvedAt?: Date | undefined;
  isDefault: boolean;
  isActive: boolean;
  slot: number;
}

export type VehicleDocument = Vehicle & { _id: Types.ObjectId; createdAt: Date; updatedAt: Date };

const seats = {
  type: Number,
  min: 1,
  max: MAX_PASSENGER_SEATS_ANY_TYPE,
  validate: { validator: Number.isSafeInteger, message: '{PATH} must be a whole number' },
};

const vehicleSchema = createSchema(
  {
    driverId: { ...refField('users'), immutable: true },
    vehicleTypeId: { ...refField('vehicleTypes'), immutable: true },
    vehicleTypeCode: {
      type: String,
      required: true,
      immutable: true,
      match: VEHICLE_TYPE_CODE_PATTERN,
    },
    make: { type: String, required: true, trim: true, minlength: 1, maxlength: 50 },
    model: { type: String, required: true, trim: true, minlength: 1, maxlength: 50 },
    color: { type: String, required: true, trim: true, minlength: 1, maxlength: 30 },
    year: { type: Number, required: true, min: 1980, max: 2100, validate: Number.isSafeInteger },
    fuelType: { type: String, enum: ['petrol', 'diesel', 'cng', 'ev'] },
    plateNumber: { type: String, required: true, match: /^[A-Z0-9]{4,15}$/ },
    declaredPassengerSeats: { ...seats, required: true },
    passengerSeatCapacity: { ...seats },
    acAvailable: { type: Boolean, required: true, default: false },
    status: enumField(VehicleStatus, { default: 'incomplete' }),
    rejectionReason: { type: String, trim: true, maxlength: 500 },
    rejectionReasonCode: enumField(ReviewReasonCode, { required: false }),
    approvedBy: refField('admins', { required: false }),
    approvedAt: { type: Date },
    isDefault: { type: Boolean, required: true, default: false },
    isActive: { type: Boolean, required: true, default: true },
    slot: { type: Number, required: true, min: 0, max: MAX_VEHICLES_PER_DRIVER - 1 },
  },
  { collection: 'vehicles' },
);
vehicleSchema.pre('validate', function () {
  if (this.get('vehicleTypeCode') !== 'BIKE') return;
  for (const field of ['declaredPassengerSeats', 'passengerSeatCapacity']) {
    const value = this.get(field) as number | undefined;
    if (value !== undefined && value !== BIKE_PASSENGER_SEATS) {
      this.invalidate(field, 'A bike carries exactly one passenger');
    }
  }
});
// Whose vehicle it is and what kind it is never change. A different vehicle is a new record.
lockFields(vehicleSchema, ['driverId', 'vehicleTypeId', 'vehicleTypeCode', 'slot']);
guardBikeSeatsOnUpdate(vehicleSchema, 'vehicleTypeCode', [
  'declaredPassengerSeats',
  'passengerSeatCapacity',
]);

export const VehicleModel = defineModel<Vehicle>('Vehicle', vehicleSchema);
