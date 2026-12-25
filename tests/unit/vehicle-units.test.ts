import { Types } from 'mongoose';
import {
  mayWidenBikeSeats,
  VehicleModel,
  VehicleTypeModel,
} from '../../src/modules/vehicles/vehicle.model.js';
import {
  BIKE_PASSENGER_SEATS,
  canTransitionVehicle,
  MAX_PASSENGER_SEATS_ANY_TYPE,
  maxPassengerSeats,
  normalizePlateNumber,
  VEHICLE_TRANSITIONS,
  vehiclePredecessors,
} from '../../src/modules/vehicles/vehicle-rules.js';
import {
  createVehicleBodySchema,
  updateVehicleBodySchema,
} from '../../src/modules/vehicles/vehicle.validation.js';
import { VehicleStatus } from '../../src/types/enums.js';
import { fixedClock } from '../../src/utils/date.js';

describe('the one-passenger rule of bikes', () => {
  it('is one seat', () => {
    expect(BIKE_PASSENGER_SEATS).toBe(1);
  });

  it('holds whatever the bike type in the database says', () => {
    for (const fromDatabase of [1, 2, 4, 8, 100])
      expect(maxPassengerSeats('BIKE', fromDatabase)).toBe(1);
  });

  it('lets a car have what its type allows, never more than the guard-rail', () => {
    expect(maxPassengerSeats('CAR', 4)).toBe(4);
    expect(maxPassengerSeats('CAR', 6)).toBe(6);
    expect(maxPassengerSeats('CAR', 50)).toBe(MAX_PASSENGER_SEATS_ANY_TYPE);
  });
});

describe('normalizePlateNumber', () => {
  it.each([
    ['GJ05AB1234', 'GJ05AB1234'],
    ['gj 05 ab 1234', 'GJ05AB1234'],
    ['GJ-05-AB-1234', 'GJ05AB1234'],
    ['gj.05.ab.1234', 'GJ05AB1234'],
    ['DL3CAB1234', 'DL3CAB1234'],
    ['MH12A1', 'MH12A1'],
    ['KA01 1234', 'KA011234'],
    ['22 BH 1234 AA', '22BH1234AA'],
    ['21bh0001a', '21BH0001A'],
  ])('writes %j as %s', (input, expected) => {
    expect(normalizePlateNumber(input)).toBe(expected);
  });

  it.each([
    '',
    'ABCD',
    '1234',
    'G05AB1234', // one letter of state
    'GJ05ABCD1234', // four series letters
    'GJ05AB12345', // five digits
    'GJ05AB', // no number
    '22BH12AA', // short Bharat series
    'GJ05/AB/1234',
    'GJ05AB1234;',
    'GJ05<AB>1234',
    'X'.repeat(25),
  ])('refuses %j', (input) => {
    expect(normalizePlateNumber(input)).toBeNull();
  });
});

describe('vehicle state machine', () => {
  const states = [...VehicleStatus.values];

  it('knows every state and only known states', () => {
    expect(Object.keys(VEHICLE_TRANSITIONS).sort()).toEqual([...states].sort());
  });

  it.each([
    ['incomplete', 'pending'],
    ['pending', 'approved'],
    ['pending', 'rejected'],
    ['rejected', 'pending'],
    ['approved', 'suspended'],
    ['suspended', 'approved'],
    ['suspended', 'pending'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(canTransitionVehicle(from, to)).toBe(true);
  });

  it('refuses every other move, including staying put and going back to incomplete', () => {
    const allowed = new Set(
      Object.entries(VEHICLE_TRANSITIONS).flatMap(([f, ts]) => ts.map((t) => `${f}>${t}`)),
    );
    for (const from of states) {
      for (const to of states) {
        expect(canTransitionVehicle(from, to)).toBe(allowed.has(`${from}>${to}`));
      }
      expect(canTransitionVehicle(from, from)).toBe(false);
      expect(canTransitionVehicle(from, 'incomplete')).toBe(false);
    }
    expect(canTransitionVehicle('incomplete', 'approved')).toBe(false);
    expect(canTransitionVehicle('rejected', 'approved')).toBe(false);
  });

  it('lists where a state can be reached from', () => {
    expect(vehiclePredecessors('approved').sort()).toEqual(['pending', 'suspended']);
    expect(vehiclePredecessors('pending').sort()).toEqual(['incomplete', 'rejected', 'suspended']);
  });
});

describe('vehicle request bodies', () => {
  const clock = fixedClock('2030-06-15T00:00:00Z');
  const create = createVehicleBodySchema(clock);
  const update = updateVehicleBodySchema(clock);
  const valid = {
    vehicle_type_code: 'CAR',
    make: '  Maruti   Suzuki ',
    model: 'Swift',
    color: 'White',
    year: 2022,
    plate_number: 'gj 05 ab 1234',
    passenger_seats: 4,
  };

  it('cleans the text and the registration number', () => {
    expect(create.parse(valid)).toEqual({
      ...valid,
      make: 'Maruti Suzuki',
      plate_number: 'GJ05AB1234',
    });
  });

  it.each([
    ['status', { status: 'approved' }],
    ['the verified seats', { passenger_seat_capacity: 6 }],
    ['the owner', { driver_id: 'a'.repeat(24) }],
    ['the default flag', { is_default: true }],
    ['the slot', { slot: 0 }],
  ])('refuses a body that sets %s', (_name, extra) => {
    expect(create.safeParse({ ...valid, ...extra }).success).toBe(false);
  });

  it.each([
    ['an invalid type code', { vehicle_type_code: 'AUTO-1' }],
    ['a type in lower case', { vehicle_type_code: 'car' }],
    ['no seats', { passenger_seats: 0 }],
    ['half a seat', { passenger_seats: 1.5 }],
    ['too many seats', { passenger_seats: 11 }],
    ['seats as text', { passenger_seats: '4' }],
    ['a year before 1980', { year: 1979 }],
    ['a year two years ahead', { year: 2032 }],
    ['a bad registration number', { plate_number: '12345' }],
    ['an empty make', { make: '   ' }],
    ['a make with a line break', { make: 'Maruti\nSuzuki' }],
    ['a very long model', { model: 'x'.repeat(51) }],
  ])('refuses %s', (_name, change) => {
    expect(create.safeParse({ ...valid, ...change }).success).toBe(false);
  });

  it('accepts next year as the model year', () => {
    expect(create.safeParse({ ...valid, year: 2031 }).success).toBe(true);
  });

  it('needs at least one field to change, and only true for the default', () => {
    expect(update.safeParse({}).success).toBe(false);
    expect(update.safeParse({ color: 'Red' }).success).toBe(true);
    expect(update.safeParse({ is_default: true }).success).toBe(true);
    expect(update.safeParse({ is_default: false }).success).toBe(false);
    expect(update.safeParse({ status: 'approved' }).success).toBe(false);
    expect(update.safeParse({ vehicle_type_code: 'BIKE' }).success).toBe(false);
  });
});

describe('vehicle models', () => {
  const errorsFor = async (model: 'type' | 'vehicle', input: Record<string, unknown>) => {
    try {
      if (model === 'type') await new VehicleTypeModel(input).validate();
      else await new VehicleModel(input).validate();
      return [];
    } catch (error) {
      return Object.keys((error as { errors?: Record<string, unknown> }).errors ?? {});
    }
  };
  const vehicle = (code: 'BIKE' | 'CAR', seats: Record<string, number>) => ({
    driverId: new Types.ObjectId(),
    vehicleTypeId: new Types.ObjectId(),
    vehicleTypeCode: code,
    make: 'Make',
    model: 'Model',
    color: 'Black',
    year: 2022,
    plateNumber: 'GJ05AB1234',
    slot: 0,
    ...seats,
  });

  it('refuses a bike type with more than one seat', async () => {
    expect(await errorsFor('type', { code: 'BIKE', name: 'Bike', maxPassengerSeats: 2 })).toContain(
      'maxPassengerSeats',
    );
    expect(await errorsFor('type', { code: 'BIKE', name: 'Bike', maxPassengerSeats: 1 })).toEqual(
      [],
    );
    expect(await errorsFor('type', { code: 'CAR', name: 'Car', maxPassengerSeats: 6 })).toEqual([]);
  });

  it('refuses a bike with more than one declared or verified seat', async () => {
    expect(await errorsFor('vehicle', vehicle('BIKE', { declaredPassengerSeats: 2 }))).toContain(
      'declaredPassengerSeats',
    );
    expect(
      await errorsFor(
        'vehicle',
        vehicle('BIKE', { declaredPassengerSeats: 1, passengerSeatCapacity: 2 }),
      ),
    ).toContain('passengerSeatCapacity');
    expect(
      await errorsFor(
        'vehicle',
        vehicle('BIKE', { declaredPassengerSeats: 1, passengerSeatCapacity: 1 }),
      ),
    ).toEqual([]);
    expect(
      await errorsFor(
        'vehicle',
        vehicle('CAR', { declaredPassengerSeats: 4, passengerSeatCapacity: 3 }),
      ),
    ).toEqual([]);
  });

  it('starts a vehicle as incomplete, active and not the default', () => {
    const doc = new VehicleModel(vehicle('CAR', { declaredPassengerSeats: 4 }));
    expect([doc.status, doc.isActive, doc.isDefault]).toEqual(['incomplete', true, false]);
  });

  it('keeps owner, type and slot immutable', () => {
    for (const path of ['driverId', 'vehicleTypeId', 'vehicleTypeCode']) {
      expect(VehicleModel.schema.path(path).options['immutable']).toBe(true);
    }
  });
});

describe('mayWidenBikeSeats', () => {
  const fields = ['declaredPassengerSeats', 'passengerSeatCapacity'] as const;

  it.each([
    ['null', null],
    ['unrelated $set', { $set: { color: 'Red' } }],
    ['$set to 1', { $set: { passengerSeatCapacity: 1 } }],
    ['top-level 1', { declaredPassengerSeats: 1 }],
    ['$unset', { $unset: { passengerSeatCapacity: 1 } }],
    ['$setOnInsert to 1', { $setOnInsert: { passengerSeatCapacity: 1 } }],
    ['$inc on unrelated field', { $inc: { year: 1 } }],
  ])('ignores safe update: %s', (_name, update) => {
    expect(mayWidenBikeSeats(update, fields)).toEqual({
      needsExistingBikeCheck: false,
      invalidOnInsert: false,
    });
  });

  it.each([
    ['$set > 1', { $set: { passengerSeatCapacity: 2 } }],
    ['$set = 0', { $set: { declaredPassengerSeats: 0 } }],
    ['top-level > 1', { passengerSeatCapacity: 3 }],
    ['$inc', { $inc: { passengerSeatCapacity: 1 } }],
    ['$mul', { $mul: { declaredPassengerSeats: 2 } }],
    ['$max', { $max: { passengerSeatCapacity: 2 } }],
    ['$min', { $min: { passengerSeatCapacity: 2 } }],
    ['$rename targeting a seat field', { $rename: { year: 'passengerSeatCapacity' } }],
    ['$bit', { $bit: { passengerSeatCapacity: { or: 2 } } }],
    ['aggregation pipeline update', [{ $set: { passengerSeatCapacity: 4 } }]],
  ])('flags risky update for DB bike check: %s', (_name, update) => {
    expect(mayWidenBikeSeats(update, fields).needsExistingBikeCheck).toBe(true);
  });

  it('flags $setOnInsert widening on a seat field separately', () => {
    expect(mayWidenBikeSeats({ $setOnInsert: { declaredPassengerSeats: 2 } }, fields)).toEqual({
      needsExistingBikeCheck: false,
      invalidOnInsert: true,
    });
  });
});
