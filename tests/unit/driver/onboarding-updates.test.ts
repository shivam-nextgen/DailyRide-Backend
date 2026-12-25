import { randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';
import { Types } from 'mongoose';
import { AuditLogModel } from '../../../src/modules/audit/audit.model.js';
import { DEFAULT_DRIVER_DOCUMENT_TYPES } from '../../../src/modules/driver/document.seed.js';
import { uploadDocumentFieldsSchema } from '../../../src/modules/driver/document.validation.js';
import {
  DriverPayoutAccountModel,
  type DriverPayoutAccountDocument,
} from '../../../src/modules/payouts/payout-account.model.js';
import {
  createPayoutAccountService,
  upsertPayoutAccountSchema,
} from '../../../src/modules/payouts/payout-account.service.js';
import { updateProfileFieldsSchema } from '../../../src/modules/users/users.validation.js';
import { createVehicleBodySchema } from '../../../src/modules/vehicles/vehicle.validation.js';
import { fixedClock } from '../../../src/utils/date.js';

describe('KYC onboarding enhancements (DRIVER_SELFIE, B1-B5)', () => {
  const clock = fixedClock('2030-06-15T10:00:00Z');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('seeds DRIVER_SELFIE as a separate mandatory driver KYC document', () => {
    const selfie = DEFAULT_DRIVER_DOCUMENT_TYPES.find((t) => t.code === 'DRIVER_SELFIE');
    expect(selfie).toMatchObject({
      code: 'DRIVER_SELFIE',
      appliesTo: 'driver',
      isRequired: true,
      hasExpiry: false,
      hasNumber: false,
      isActive: true,
    });
  });

  it('validates B1 profile KYC fields (address, city, 6-digit pincode, E.164 emergency_contact)', () => {
    const schema = updateProfileFieldsSchema(clock);
    expect(
      schema.parse({
        address: 'B-402, Shantiniketan Residency',
        city: 'Surat',
        pincode: '395009',
        emergency_contact: '+919876543210',
      }),
    ).toEqual({
      address: 'B-402, Shantiniketan Residency',
      city: 'Surat',
      pincode: '395009',
      emergency_contact: '+919876543210',
    });
    expect(schema.safeParse({ pincode: '1234' }).success).toBe(false);
    expect(schema.safeParse({ emergency_contact: '9876543210' }).success).toBe(false);
  });

  it('validates B2 optional vehicle fuel_type and B3 licence vehicle_class', () => {
    const vehicleSchema = createVehicleBodySchema(clock);
    expect(
      vehicleSchema.parse({
        vehicle_type_code: 'CAR',
        make: 'Honda',
        model: 'City',
        color: 'White',
        year: 2024,
        fuel_type: 'cng',
        plate_number: 'GJ05AB1234',
        passenger_seats: 4,
      }).fuel_type,
    ).toBe('cng');
    expect(
      vehicleSchema.safeParse({
        vehicle_type_code: 'CAR',
        make: 'Honda',
        model: 'City',
        color: 'White',
        year: 2024,
        fuel_type: 'jetfuel',
        plate_number: 'GJ05AB1234',
        passenger_seats: 4,
      }).success,
    ).toBe(false);

    expect(
      uploadDocumentFieldsSchema(clock).parse({
        document_type_id: '507f1f77bcf86cd799439011',
        vehicle_class: 'LMV / MCWG',
      }).vehicle_class,
    ).toBe('LMV / MCWG');
  });

  it('encrypts bank account number at rest, masks output, and validates IFSC/UPI (B5)', async () => {
    const driverId = new Types.ObjectId().toHexString();
    const key = randomBytes(32);
    let savedEncrypted = '';

    jest.spyOn(DriverPayoutAccountModel, 'findOneAndUpdate').mockImplementation((_f, update) => {
      const setObj = (update as { $set?: { accountNumberEncrypted?: string } }).$set ?? {};
      savedEncrypted = setObj.accountNumberEncrypted ?? '';
      const doc: DriverPayoutAccountDocument = {
        _id: new Types.ObjectId(),
        driverId: new Types.ObjectId(driverId),
        method: 'bank',
        accountHolderName: 'Rohan Patel',
        accountNumberLast4: '8442',
        ifscCode: 'HDFC0001234',
        verificationStatus: 'pending',
        createdAt: new Date('2030-06-15T10:00:00Z'),
        updatedAt: new Date('2030-06-15T10:00:00Z'),
      };
      return {
        lean: jest.fn<() => Promise<DriverPayoutAccountDocument>>().mockResolvedValue(doc),
      } as never;
    });
    const auditSpy = jest.spyOn(AuditLogModel, 'create').mockResolvedValue([] as never);

    const service = createPayoutAccountService({ encryptionKey: key });
    const parsed = upsertPayoutAccountSchema.parse({
      method: 'bank',
      account_holder_name: 'Rohan Patel',
      account_number: '50100482918442',
      ifsc_code: 'hdfc0001234',
    });
    const view = await service.upsert(driverId, parsed);

    expect(savedEncrypted).not.toBe('');
    expect(savedEncrypted).not.toContain('50100482918442');
    expect(view.accountNumberMasked).toBe('****8442');
    expect(view.ifscCode).toBe('HDFC0001234');
    expect(view.verificationStatus).toBe('pending');
    expect(auditSpy).toHaveBeenCalledTimes(1);

    expect(upsertPayoutAccountSchema.parse({ method: 'upi', upi_id: 'Rohan@OKAxis' })).toEqual({
      method: 'upi',
      upi_id: 'rohan@okaxis',
    });
    expect(
      upsertPayoutAccountSchema.safeParse({
        method: 'bank',
        account_holder_name: 'Bad',
        account_number: '123',
        ifsc_code: 'BADIFSC',
      }).success,
    ).toBe(false);
    expect(upsertPayoutAccountSchema.safeParse({ method: 'upi', upi_id: 'invalid' }).success).toBe(
      false,
    );
  });
});
