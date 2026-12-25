import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import type { DriverService } from '../../../src/modules/driver/driver.service.js';
import {
  MAX_VEHICLES_PER_DRIVER,
  MAX_VEHICLES_PER_TYPE,
} from '../../../src/modules/vehicles/vehicle-rules.js';
import {
  VehicleModel,
  VehicleTypeModel,
  type VehicleDocument,
} from '../../../src/modules/vehicles/vehicle.model.js';
import { createVehicleService } from '../../../src/modules/vehicles/vehicle.service.js';

const DRIVER_ID = new Types.ObjectId().toHexString();
const CAR_TYPE_ID = new Types.ObjectId();
const BIKE_TYPE_ID = new Types.ObjectId();

function makeDriverService(): DriverService {
  return {
    getVerificationStatus: jest.fn<DriverService['getVerificationStatus']>().mockResolvedValue({
      kycStatus: 'approved',
      rejectionReason: null,
      rejectionReasonCode: null,
      approvedAt: '2030-01-01T00:00:00.000Z',
    }),
  } as unknown as DriverService;
}

function makeVehicleDoc(
  type: 'CAR' | 'BIKE',
  plateNumber: string,
  slot: number,
  isDefault: boolean,
): VehicleDocument {
  return {
    _id: new Types.ObjectId(),
    driverId: new Types.ObjectId(DRIVER_ID),
    vehicleTypeId: type === 'CAR' ? CAR_TYPE_ID : BIKE_TYPE_ID,
    vehicleTypeCode: type,
    make: type === 'CAR' ? 'Maruti' : 'Honda',
    model: type === 'CAR' ? 'Swift' : 'Activa',
    color: 'White',
    year: 2024,
    plateNumber,
    declaredPassengerSeats: type === 'CAR' ? 4 : 1,
    acAvailable: type === 'CAR',
    status: 'incomplete',
    isDefault,
    isActive: true,
    slot,
    createdAt: new Date('2030-01-01T00:00:00.000Z'),
    updatedAt: new Date('2030-01-01T00:00:00.000Z'),
  };
}

describe('vehicle per-driver type limits (max 1 Bike + 1 Car)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function mockTypeLookup(code: 'CAR' | 'BIKE') {
    return jest.spyOn(VehicleTypeModel, 'findOne').mockReturnValue({
      lean: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        _id: code === 'CAR' ? CAR_TYPE_ID : BIKE_TYPE_ID,
        code,
        name: code === 'CAR' ? 'Car' : 'Bike',
        maxPassengerSeats: code === 'CAR' ? 6 : 1,
        isActive: true,
      }),
    } as never);
  }

  function mockExistingVehicles(
    docs: {
      slot: number;
      isDefault: boolean;
      isActive: boolean;
      vehicleTypeCode: 'CAR' | 'BIKE';
    }[],
  ) {
    return jest.spyOn(VehicleModel, 'find').mockReturnValue({
      select: jest.fn().mockReturnValue({
        limit: jest.fn().mockReturnValue({
          lean: jest.fn<() => Promise<typeof docs>>().mockResolvedValue(docs),
        }),
      }),
    } as never);
  }

  it('caps drivers at 1 per type and 2 total vehicles', () => {
    expect(MAX_VEHICLES_PER_TYPE).toBe(1);
    expect(MAX_VEHICLES_PER_DRIVER).toBe(2);
  });

  it('allows one Car and then one Bike for the same driver', async () => {
    const service = createVehicleService({ driver: makeDriverService() });

    mockTypeLookup('CAR');
    mockExistingVehicles([]);
    jest.spyOn(VehicleModel, 'create').mockResolvedValueOnce({
      toObject: () => makeVehicleDoc('CAR', 'GJ05AB1234', 0, true),
    } as never);

    const car = await service.create(DRIVER_ID, {
      vehicle_type_code: 'CAR',
      make: 'Maruti',
      model: 'Swift',
      color: 'White',
      year: 2024,
      plate_number: 'GJ05AB1234',
      passenger_seats: 4,
    });
    expect(car.vehicleTypeCode).toBe('CAR');

    jest.restoreAllMocks();
    mockTypeLookup('BIKE');
    mockExistingVehicles([{ slot: 0, isDefault: true, isActive: true, vehicleTypeCode: 'CAR' }]);
    jest.spyOn(VehicleModel, 'create').mockResolvedValueOnce({
      toObject: () => makeVehicleDoc('BIKE', 'GJ05CD5678', 1, false),
    } as never);

    const bike = await service.create(DRIVER_ID, {
      vehicle_type_code: 'BIKE',
      make: 'Honda',
      model: 'Activa',
      color: 'Black',
      year: 2024,
      plate_number: 'GJ05CD5678',
      passenger_seats: 1,
    });
    expect(bike.vehicleTypeCode).toBe('BIKE');
    expect(bike.isDefault).toBe(false);
  });

  it('rejects a second Car and a second Bike with 409 CONFLICT', async () => {
    const service = createVehicleService({ driver: makeDriverService() });

    mockTypeLookup('CAR');
    mockExistingVehicles([{ slot: 0, isDefault: true, isActive: true, vehicleTypeCode: 'CAR' }]);
    await expect(
      service.create(DRIVER_ID, {
        vehicle_type_code: 'CAR',
        make: 'Hyundai',
        model: 'i20',
        color: 'Red',
        year: 2024,
        plate_number: 'GJ05EF9999',
        passenger_seats: 4,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });

    jest.restoreAllMocks();
    mockTypeLookup('BIKE');
    mockExistingVehicles([{ slot: 0, isDefault: true, isActive: true, vehicleTypeCode: 'BIKE' }]);
    await expect(
      service.create(DRIVER_ID, {
        vehicle_type_code: 'BIKE',
        make: 'TVS',
        model: 'Jupiter',
        color: 'Blue',
        year: 2024,
        plate_number: 'GJ05GH8888',
        passenger_seats: 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });

  it('maps concurrent MongoDB 11000 duplicate-type race to 409 CONFLICT', async () => {
    const service = createVehicleService({ driver: makeDriverService() });
    mockTypeLookup('CAR');
    mockExistingVehicles([]);
    jest.spyOn(VehicleModel, 'create').mockRejectedValueOnce({
      code: 11000,
      keyPattern: { driverId: 1, vehicleTypeCode: 1 },
    });

    await expect(
      service.create(DRIVER_ID, {
        vehicle_type_code: 'CAR',
        make: 'Maruti',
        model: 'Baleno',
        color: 'Grey',
        year: 2024,
        plate_number: 'GJ05ZZ1111',
        passenger_seats: 4,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});
