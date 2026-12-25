import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { runWithActor } from '../../../src/modules/audit/actor.js';
import type { DriverService } from '../../../src/modules/driver/driver.service.js';
import { createReviewService } from '../../../src/modules/driver/review.service.js';
import { escapeSearchRegex } from '../../../src/modules/users/user.service.js';
import type { VehicleService } from '../../../src/modules/vehicles/vehicle.service.js';
import { FakeObjectStorage } from '../../../src/services/storage/index.js';

const ADMIN_ACTOR = { type: 'admin' as const, id: new Types.ObjectId().toHexString() };
const DRIVER_ID = new Types.ObjectId().toHexString();
const VEHICLE_ID = new Types.ObjectId().toHexString();

describe('T8: admin search sanitization and suspend/reactivate workflows', () => {
  it('escapes regex metacharacters for admin search safely', () => {
    expect(escapeSearchRegex('+91 (987) 654.*32?')).toBe('\\+91 \\(987\\) 654\\.\\*32\\?');
  });

  it('suspends and reactivates drivers using exact state-machine guards', async () => {
    const transitionKycStatus = jest.fn<DriverService['transitionKycStatus']>().mockResolvedValue({
      id: DRIVER_ID,
      kycStatus: 'suspended',
      rejectionReason: 'Safety complaint',
      rejectionReasonCode: null,
      approvedAt: null,
      totalRides: 0,
      totalEarningsPaise: 0,
      cancellationStrikeCount: 0,
      createdAt: '2030-01-01T00:00:00.000Z',
    });

    const service = createReviewService({
      storage: new FakeObjectStorage({ signedUrlTtlSeconds: 300 }),
      driver: { transitionKycStatus } as unknown as DriverService,
      vehicles: {} as VehicleService,
      encryptionKey: Buffer.alloc(32, 1),
      signedUrlTtlSeconds: 300,
    });

    await runWithActor(ADMIN_ACTOR, () => service.suspendDriver(DRIVER_ID, 'Safety complaint'));
    expect(transitionKycStatus).toHaveBeenCalledWith({
      userId: DRIVER_ID,
      to: 'suspended',
      reason: 'Safety complaint',
      onlyFrom: ['approved'],
    });

    await runWithActor(ADMIN_ACTOR, () => service.reactivateDriver(DRIVER_ID));
    expect(transitionKycStatus).toHaveBeenCalledWith({
      userId: DRIVER_ID,
      to: 'approved',
      onlyFrom: ['suspended'],
    });
  });

  it('suspends/reactivates vehicles and refuses reactivating a disabled vehicle type', async () => {
    const transitionStatus = jest.fn<VehicleService['transitionStatus']>().mockResolvedValue({
      id: VEHICLE_ID,
      vehicleTypeCode: 'CAR',
      make: 'Maruti',
      model: 'Swift',
      color: 'White',
      year: 2024,
      fuelType: null,
      plateNumber: 'GJ05AB1234',
      declaredPassengerSeats: 4,
      passengerSeatCapacity: 4,
      acAvailable: true,
      status: 'suspended',
      rejectionReason: 'Expired insurance',
      rejectionReasonCode: null,
      approvedAt: null,
      isDefault: true,
      createdAt: '2030-01-01T00:00:00.000Z',
    });
    const getForReview = jest.fn<VehicleService['getForReview']>().mockResolvedValue({
      id: VEHICLE_ID,
      driverId: DRIVER_ID,
      vehicleTypeCode: 'BIKE',
      make: 'Honda',
      model: 'Activa',
      color: 'Black',
      year: 2024,
      fuelType: null,
      plateNumber: 'GJ05CD5678',
      declaredPassengerSeats: 1,
      passengerSeatCapacity: 1,
      maxPassengerSeats: 1,
      typeIsActive: false,
      acAvailable: false,
      status: 'suspended',
      rejectionReason: 'Paused',
      rejectionReasonCode: null,
      approvedAt: null,
      isDefault: false,
      createdAt: '2030-01-01T00:00:00.000Z',
    });

    const service = createReviewService({
      storage: new FakeObjectStorage({ signedUrlTtlSeconds: 300 }),
      driver: {} as DriverService,
      vehicles: { transitionStatus, getForReview } as unknown as VehicleService,
      encryptionKey: Buffer.alloc(32, 1),
      signedUrlTtlSeconds: 300,
    });

    await runWithActor(ADMIN_ACTOR, () => service.suspendVehicle(VEHICLE_ID, 'Expired insurance'));
    expect(transitionStatus).toHaveBeenCalledWith({
      vehicleId: VEHICLE_ID,
      to: 'suspended',
      reason: 'Expired insurance',
      onlyFrom: ['approved'],
    });

    await expect(
      runWithActor(ADMIN_ACTOR, () => service.reactivateVehicle(VEHICLE_ID)),
    ).rejects.toMatchObject({ code: 'CONFLICT', statusCode: 409 });
  });
});
